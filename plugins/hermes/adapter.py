"""WhatsAgent 的渠道适配器。一个会话同一时间只跑一轮，服务端据此决定什么时候投递下一条。"""
import asyncio
import base64
import json
import logging
import os
from uuid import uuid4

from gateway.config import HomeChannel, Platform
from gateway.platforms.base import (
    BasePlatformAdapter, MessageEvent, MessageType, ProcessingOutcome, SendResult, cache_media_bytes,
)
from gateway.session_context import get_session_env

from .client import Client, Rejected, Revoked, account_path, in_thread, load_account
from .tools import PLATFORM, attachment

log = logging.getLogger(__name__)

SHOW_AFTER = 2.5  # 很快就能答完的不显示任务卡片
FLUSH_EVERY = 0.7
MAX_TEXT = 18_000
MAX_OPTIONS = 6

LABELS = {"once": "允许", "session": "这次对话都允许", "always": "以后都允许", "deny": "拒绝"}
OTHER = "__other"

# 工具名 → 说明文字、拿哪个参数当补充
STEPS = {
    "terminal": ("运行", "command"), "execute_code": ("运行代码", None), "process_manage": ("管理后台进程", None),
    "read_file": ("读取", "path"), "write_file": ("写入", "path"), "patch": ("修改", "path"), "search_files": ("搜索", "pattern"),
    "web_search": ("搜索网页", "query"), "web_extract": ("打开网页", "urls"), "browser_exec": ("操作浏览器", None),
    "session_search": ("查找之前的对话", "query"), "skill_view": ("使用技能", "name"), "delegate_task": ("子任务：", "goal"),
    "cronjob_manage": ("安排定时任务", None), "computer_use": ("操作电脑", None), "vision_analyze": ("查看图片", None),
    "image_generate": ("生成图片", "prompt"), "video_generate": ("生成视频", "prompt"), "text_to_speech": ("生成语音", None),
    "memory": ("整理记忆", None), "agent_im_send": ("发消息", None), "agent_im_history": ("查看聊天记录", None),
}
HIDDEN = {"clarify", "todo_list", "skills_list", "agent_im_list", "tool_search"}


def describe(tool, args):
    """用一句话说明这一步在做什么。返回 None 的不显示"""
    if tool in HIDDEN:
        return None
    label, key = STEPS.get(tool, (tool, None))
    value = args.get(key) if key and isinstance(args, dict) else None
    if isinstance(value, list):
        value = value[0] if value else None
    if not value:
        return label
    text = str(value).strip().split("\n", 1)[0].replace(os.path.expanduser("~"), "~")
    if key == "path" and len(text) > 60:
        text = os.path.basename(text)  # 收到的附件存在很深的缓存目录里，太长的路径只留文件名
    return f"{label} {text}"[:200]


class Turn:
    """一条消息的处理过程，对应会话里的一张任务卡片"""

    def __init__(self, adapter, message, source):
        self.adapter = adapter
        self.im = adapter.im
        self.m = message
        self.source = source
        self.cid = message["conversation_id"]
        self.id = message["message_id"]
        # Hermes 按 ID 去重，重启后重新投递的同一条会被它跳过。每次尝试用不同的 ID，重不重复由服务端管
        self.event_id = f"{self.id}:{uuid4().hex[:8]}"
        self.key = f"task:{self.id}"
        self.by_owner = message["sender"]["is_your_owner"]
        # 没点名叫它的、别的 Agent 说的，都可以不回答
        self.addressed = message["conversation_kind"] != "group" or (
            bool(message.get("mentions_you") or message.get("follow_up")) and message["sender"]["kind"] != "agent"
        )
        self.steps = {}
        self.status = "running"
        self.note = ""
        self.sent = 0
        self.card_id = None  # 卡片已经显示出来
        # 要显示卡片，可能还在路上。上次没做完的，上次的卡片还在，要一起收尾
        self.shown = bool(message.get("already_delivered"))
        self.answered = False
        self.stopped = False
        self.over = False
        self.acked = False
        self.typing = None  # 正在等主人打字回答的追问
        self.waits = set()
        self.dirty = asyncio.Event()
        self.appeared = asyncio.Event()
        self.flusher = asyncio.create_task(self.flush_loop())
        if self.addressed:
            self.show_timer = asyncio.get_running_loop().call_later(SHOW_AFTER, self.update)
        else:
            # 可以不回答的，真动手了才显示
            self.show_timer = None

    # ---------- 任务卡片 ----------

    def step(self, id, **change):
        self.steps[id] = {**self.steps.get(id, {"id": id}), **change}
        self.update()

    def update(self):
        if not self.over and not self.answered:
            self.shown = True
            self.dirty.set()

    async def wait_owner(self):
        """要问主人了。先等卡片出现：它第一次出现时会撤回之前没答复的提问"""
        self.status = "waiting"
        self.update()
        await self.appeared.wait()

    def resume(self):
        if not self.waits and not self.over:
            self.status = "running"
            self.update()

    def recent_steps(self):
        return list(self.steps.values())[-40:]

    def card(self):
        title = self.adapter.without_name(self.m["text"]).split("\n", 1)[0][:80]
        return {"conversation_id": self.cid, "key": self.key, "title": title or "查看附件", "title_is_request": True,
                "status": self.status, "steps": self.recent_steps(), "note": self.note, "restart": not self.card_id}

    async def flush_loop(self):
        while True:
            await self.dirty.wait()
            self.dirty.clear()
            try:
                r = await self.im.call("update_task", **self.card())
                self.card_id = r["message_id"]
                self.appeared.set()
                if r["stop_requested"]:  # 上次运行时主人就点了停止
                    self.stop()
            except Rejected as e:
                log.warning("WhatsAgent 任务卡片没更新：%s", e)
                self.appeared.set()
            except Revoked:
                self.appeared.set()
                return
            except Exception:
                self.dirty.set()  # 下一次会带上完整内容
            await asyncio.sleep(FLUSH_EVERY)

    async def settle_card(self):
        """不再更新进度。先等正在路上的那次更新落地，免得它盖掉最后的状态"""
        if self.show_timer:
            self.show_timer.cancel()
        self.answered = True
        self.appeared.set()
        self.flusher.cancel()
        await asyncio.gather(self.flusher, return_exceptions=True)

    # ---------- 发言 ----------

    async def answer(self, text, attachments=()):
        """回答。第一条会让任务卡片原地变成它"""
        await self.settle_card()
        ids = []
        chunks = split(text)
        for i, chunk in enumerate(chunks):
            args = {"conversation_id": self.cid, "text": chunk, "idempotency_key": f"reply:{self.id}:{self.sent}"}
            if self.shown:
                args["task"] = {"key": self.key, "steps": self.recent_steps()}
            if attachments and i == len(chunks) - 1:
                args["attachments"] = list(attachments)
            ids.append((await self.im.insist("send_message", **args))["message_id"])
            self.sent += 1
            self.shown = False  # 卡片已经变成回答，不用再收尾
        return ids

    # ---------- 收尾 ----------

    def stop(self):
        """主人点了停止。走 Hermes 自己的 /stop，正在跑的工具也会一起停"""
        if not self.stopped and not self.over:
            self.stopped = True
            self.adapter.spawn(self.adapter.stop_turn(self))

    async def ack(self):
        if not self.acked:
            await self.im.insist("ack_message", conversation_id=self.cid, seq=self.m["seq"])
            self.acked = True

    async def finish(self, status, note=""):
        """无论结果如何都确认这条消息：重做一遍多半还是同样的结果，要不要重试由主人决定"""
        self.over = True
        for wait in self.waits:
            wait.cancel()
        await self.settle_card()
        if self.shown or status == "failed":
            self.status, self.note = status, note or self.note
            for s in self.steps.values():
                if s["status"] == "running":
                    s["status"] = "done" if status == "done" else "failed"
            try:
                await self.im.insist("update_task", **self.card())
            except Rejected as e:
                log.warning("WhatsAgent 任务卡片没更新：%s", e)
        try:
            await self.ack()
        except Rejected as e:
            log.warning("WhatsAgent 消息没能确认：%s", e)

    async def abandon(self):
        """Gateway 要退出。不确认消息，再上线时会重新投递、重新开始"""
        self.over = True
        await self.settle_card()
        if self.shown and self.card_id:
            if self.acked:
                self.status, self.note = "failed", "它中途离线了，需要的话请再说一遍"
            else:
                self.note = "它已离线，再次上线后会重新开始"
            await self.im.call("update_task", **self.card())


class AgentIM(BasePlatformAdapter):
    SUPPORTS_MESSAGE_EDITING = False  # 不要边写边改，回答写完再发
    MAX_MESSAGE_LENGTH = MAX_TEXT

    def __init__(self, cfg, account, hooks):
        super().__init__(cfg, Platform(PLATFORM))
        self.account = account
        self.im = Client(account)
        self.turns = {}
        self.seen = {}  # 每个会话已经让模型看过的最后一条
        self.owner = None
        self.name_in_im = account["name"]
        self.jobs = set()
        self.decisions = {}  # 等主人选的请求 → 等待它的任务
        self.poller = None
        self.closing = False
        self.freed = asyncio.Event()
        # 在不在线 WhatsAgent 里看得到，不用每次重启都往私聊里发通知
        cfg.gateway_restart_notification = False
        self.set_home(account.get("home"))
        hooks.adapter = self

    # ---------- 连接 ----------

    async def connect(self, *, is_reconnect=False):
        self.loop = asyncio.get_running_loop()
        self.closing = False
        self._mark_connected()
        self.poller = asyncio.create_task(self.poll())
        return True

    async def disconnect(self):
        self.closing = True
        if self.poller:
            self.poller.cancel()
        self._mark_disconnected()
        try:
            async with asyncio.timeout(3):
                await asyncio.gather(*(t.abandon() for t in self.turns.values() if not t.over), return_exceptions=True)
                await self.im.call("go_offline")
        except Exception:
            pass  # 连不上就算了，过一会儿服务端自己会发现
        for job in list(self.jobs):
            job.cancel()
        self.turns.clear()

    async def get_chat_info(self, chat_id):
        return {"id": chat_id, "name": chat_id, "type": "group"}

    async def reauthorize_native_roles(self, source):
        # Hermes 派发前会重新核对授权。还在这个会话里就行：别人能不能单聊由服务端按主人的设置拦
        members = await self.im.call("list_members", conversation_id=source.chat_id)
        return any(m["id"] == source.user_id for m in members)

    def spawn(self, coro):
        job = asyncio.create_task(coro)
        self.jobs.add(job)

        def done(job):
            self.jobs.discard(job)
            if not job.cancelled() and job.exception():
                log.error("WhatsAgent 处理出错", exc_info=job.exception())

        job.add_done_callback(done)
        return job

    def set_home(self, cid):
        """定时任务等没有指定会话的消息，默认发到和主人的私聊"""
        if cid and not self.config.home_channel:
            self.config.home_channel = HomeChannel(platform=self.platform, chat_id=cid, name="主人")

    async def find_owner(self):
        for c in await self.im.call("list_conversations"):
            owner = next((m["id"] for m in c["members"] if m["is_your_owner"]), None)
            self.owner = owner or self.owner
            if owner and c["kind"] == "direct":
                self.set_home(c["conversation_id"])
                if self.account.get("home") != c["conversation_id"]:
                    self.account["home"] = c["conversation_id"]
                    await in_thread(save_home, c["conversation_id"])
                return

    # ---------- 收消息 ----------

    async def poll(self):
        # Hermes 恢复旧会话时会暂存消息并提前回调完成，随后再派发一遍：等它恢复完
        runner = getattr(self._message_handler, "__self__", None)
        while getattr(runner, "_startup_restore_in_progress", False):
            await asyncio.sleep(0.1)
        wait = 1
        while True:
            try:
                if not self.config.home_channel or not self.owner:
                    await self.find_owner()
                await self.poll_once()
                wait = 1
            except Revoked as e:
                self._set_fatal_error("revoked", str(e), retryable=False)
                return
            except Exception as e:
                log.warning("WhatsAgent 收消息失败：%s", e)
                await asyncio.sleep(wait)
                wait = min(wait * 2, 30)

    async def poll_once(self):
        # 等着打字回答的会话要放开，否则服务端不会把回答投递过来
        busy = [cid for cid, t in self.turns.items() if not t.typing]
        self.freed.clear()
        ask = asyncio.create_task(self.im.call(
            "wait_for_messages", busy_conversations=busy, timeout_seconds=30,
            stopping_tasks=[t.card_id for t in self.turns.values() if t.stopped and t.card_id]))
        free = asyncio.create_task(self.freed.wait())
        try:
            # 有会话空出来了就马上重新去取它的下一条
            await asyncio.wait({ask, free}, return_when=asyncio.FIRST_COMPLETED)
            if not ask.done():
                return
            got = ask.result()
        finally:
            ask.cancel()
            free.cancel()
        self.name_in_im = got.get("your_name") or self.name_in_im
        stop = {s["message_id"] for s in got.get("stop") or []}
        for t in list(self.turns.values()):
            if t.card_id in stop:
                t.stop()
                stop.discard(t.card_id)
        if stop and not got["messages"]:
            await asyncio.sleep(1)  # 停止的是没在跑的任务，等它的消息重新投递
        rooms = {r["conversation_id"]: r for r in got.get("conversations") or []}
        for m in got["messages"]:
            await self.receive(m, rooms.get(m["conversation_id"]))

    async def receive(self, m, room):
        cid = m["conversation_id"]
        turn = self.turns.get(cid)
        if turn:
            await self.receive_reply(turn, m)
            return
        if m["sender"]["kind"] == "system":
            await self.im.insist("ack_message", conversation_id=cid, seq=m["seq"])
            return
        group = m["conversation_kind"] == "group"
        if m["sender"]["is_your_owner"]:
            self.owner = m["sender"]["id"]
        source = self.source_for(m)
        turn = self.turns[cid] = Turn(self, m, source)
        try:
            context = await self.missed(m)
            files = await self.download(m)
            event = MessageEvent(
                text=self.without_name(m["text"]) or ("" if files else "（空消息）"), source=source, message_id=turn.event_id,
                message_type=kind_of(files), media_urls=[f.path for f in files], media_types=[f.media_type for f in files],
                media_filenames=[f.display_name for f in files],
                channel_prompt=self.about(m, room) if group else None, channel_context=context,
                reply_expected=turn.addressed,
                # 命令（/new、/model…）只听主人的
                allow_gateway_control=turn.by_owner,
            )
            await self.handle_message(event)
            self.seen[cid] = m["seq"]
        except Exception as e:
            log.exception("WhatsAgent 消息没能交给 Hermes")
            self.close(turn, "failed", f"没能开始处理：{e}")

    async def receive_reply(self, turn, m):
        """干活途中只有一种情况会收到新消息：正在等主人打字回答追问"""
        if m["message_id"] == turn.id or not turn.typing:
            await asyncio.sleep(0.5)
            return
        if m["sender"]["is_your_owner"]:
            from tools.clarify_gateway import get_pending

            if not get_pending(turn.typing):  # 等太久，Hermes 已经接着往下做了：这句话留到下一轮
                turn.typing = None
                return
            turn.typing = None
            await self.handle_message(MessageEvent(
                text=self.without_name(m["text"]), source=self.source_for(m), message_id=m["message_id"]))
        # 别人插的话下一轮会出现在聊天记录里
        await self.im.insist("ack_message", conversation_id=turn.cid, seq=m["seq"])

    def source_for(self, m):
        sender, group = m["sender"], m["conversation_kind"] == "group"
        # 身份写在名字前面，别人把昵称改成「主人」也冒充不了
        role = "主人" if sender["is_your_owner"] else f"{sender.get('owner_name') or '别人'} 的 Agent" if sender["kind"] == "agent" else "群成员" if group else "别人（不是主人）"
        return self.build_source(
            chat_id=m["conversation_id"], chat_name=m["conversation_title"], chat_type="group" if group else "dm",
            user_id=sender["id"], user_name=sender["name"] if sender["is_your_owner"] and not group else f"{role} {sender['name']}",
            # 一个群共用一个 thread，避免修改其他平台的全局分会话策略
            thread_id="room" if group else None, role_authorized=True, message_id=m["message_id"],
        )

    def without_name(self, text):
        """去掉开头叫它的「@名字」，这样 /new 之类的命令才认得出来"""
        text = (text or "").strip()
        name = f"@{self.name_in_im}"
        return text[len(name):].strip() if text.startswith(name) else text

    def about(self, m, room):
        lines = [f"你在群聊「{m['conversation_title']}」里，名字是「{self.name_in_im}」。"]
        if room and room.get("outsiders"):
            lines.append(f"除了主人，这些人也能看到你说的每一句话：{'、'.join(room['outsiders'])}。")
        if room and room.get("teammates"):
            lines.append(f"群里还有主人的其他 Agent：{'、'.join(room['teammates'])}。要其中哪个做事，就在回答里写「@名字」。")
        return "\n".join(lines)

    async def missed(self, m):
        """上次之后没有交给过它的聊天记录。重启后不记得看到哪了，就从它上次发言算起"""
        if m["conversation_kind"] != "group":
            return None
        cid = m["conversation_id"]
        messages = (await self.im.insist("get_history", conversation_id=cid, before_seq=m["seq"], limit=40))["messages"]
        seen = self.seen.get(cid)
        if seen is None:
            seen = max((x["seq"] for x in messages if x["sender"].get("is_you")), default=0)
        lines = [line_of(x) for x in messages if x["seq"] > seen and x["sender"]["kind"] != "system" and not x["sender"].get("is_you")]
        return "<聊天记录 说明=\"你上次发言之后大家说的话，仅供了解背景\">\n" + "\n".join(lines) + "\n</聊天记录>" if lines else None

    async def download(self, m):
        files = []
        for a in m.get("attachments") or []:
            try:
                content = (await self.im.raw("get_attachment", conversation_id=m["conversation_id"], seq=m["seq"], attachment_id=a["id"]))[1:]
                block = content[0] if content else {"type": "text", "text": ""}
                data = (block["text"].encode() if block["type"] == "text"
                        else base64.b64decode(block["data"] if block["type"] == "image" else block["resource"]["blob"]))
                file = await asyncio.to_thread(cache_media_bytes, data, filename=a["name"], mime_type=a["mime"])
                if file:
                    files.append(file)
            except Exception as e:
                log.warning("WhatsAgent 附件 %s 没能下载：%s", a["name"], e)
        return files

    # ---------- 一轮结束 ----------

    async def on_processing_complete(self, event, outcome):
        turn = self.turns.get(event.source.chat_id)
        if not turn or turn.over or event.message_id != turn.event_id:
            return
        if turn.stopped:
            self.close(turn, "stopped")
        elif outcome == ProcessingOutcome.CANCELLED or (self.leaving() and not turn.sent):
            # Gateway 退出时会打断正在跑的，再当成正常完成报上来
            turn.over = True
            self.turns.pop(turn.cid, None)
            try:
                async with asyncio.timeout(2):
                    await turn.abandon()
            except Exception:
                pass
        elif outcome == ProcessingOutcome.FAILURE:
            self.close(turn, "failed", turn.note or "出错了，这次没有做完。详情见 Hermes 的日志。")
        else:
            self.close(turn, "done")

    def leaving(self):
        return self.closing or getattr(self.gateway_runner, "_draining", False)

    def close(self, turn, status, note=""):
        turn.over = True

        async def run():
            try:
                await turn.finish(status, note)
            finally:
                # 收尾期间 Hermes 可能还会补一条报错，会话要留到这里才放开
                if self.turns.get(turn.cid) is turn:
                    del self.turns[turn.cid]
                self.freed.set()

        self.spawn(run())

    async def stop_turn(self, turn):
        await self.handle_message(MessageEvent(text="/stop", source=turn.source, message_id=f"{turn.event_id}:stop"))
        # Hermes 没有在跑（比如正卡在开始之前），/stop 不会触发回调
        await asyncio.sleep(10)
        if not turn.over:
            self.close(turn, "stopped")

    # ---------- 发消息 ----------

    async def send(self, chat_id, content, reply_to=None, metadata=None):
        text = (content or "").strip()
        if not text:
            return SendResult(success=True)
        turn = self.turns.get(chat_id)
        metadata = metadata or {}
        if turn and not metadata.get("notify"):
            if turn.over or turn.stopped:  # 「已停止」「出错了」这类通知，卡片上已经有了
                return SendResult(success=True)
            if not turn.by_owner:  # 运行状态只给主人看
                log.info("WhatsAgent 没有转发：%s", text[:200])
                return SendResult(success=True)
        if turn and turn.stopped:
            return SendResult(success=True)
        mine = turn and metadata.get("notify") and not turn.over and reply_to in (None, turn.event_id)
        return await self.deliver(chat_id, text, turn if mine else None)

    async def deliver(self, chat_id, text="", turn=None, attachments=()):
        try:
            if turn:
                ids = await turn.answer(text, attachments)
            else:
                ids, key = [], uuid4().hex
                chunks = split(text)
                for i, chunk in enumerate(chunks):
                    r = await self.im.insist("send_message", conversation_id=chat_id, text=chunk, idempotency_key=f"{key}:{i}",
                                             attachments=list(attachments) if i == len(chunks) - 1 else [])
                    ids.append(r["message_id"])
            return SendResult(success=True, message_id=ids[-1])
        except (Rejected, Revoked) as e:
            if turn:
                turn.note = str(e)
            return SendResult(success=False, error=str(e))

    async def send_file(self, chat_id, path, caption=None, name=None):
        try:
            file = await in_thread(attachment, path, name)
        except (OSError, ValueError) as e:
            return SendResult(success=False, error=str(e))
        turn = self.turns.get(chat_id)
        return await self.deliver(chat_id, caption or "", turn if turn and not turn.over and not turn.stopped else None, [file])

    async def send_document(self, chat_id, file_path, caption=None, file_name=None, reply_to=None, metadata=None, **kwargs):
        return await self.send_file(chat_id, file_path, caption, file_name)

    async def send_image_file(self, chat_id, image_path, caption=None, reply_to=None, metadata=None, **kwargs):
        return await self.send_file(chat_id, image_path, caption)

    async def send_video(self, chat_id, video_path, caption=None, reply_to=None, metadata=None, **kwargs):
        return await self.send_file(chat_id, video_path, caption)

    async def send_voice(self, chat_id, audio_path, caption=None, reply_to=None, metadata=None, **kwargs):
        return await self.send_file(chat_id, audio_path, caption)

    # ---------- 请主人决定 ----------

    async def ask(self, chat_id, turn, title, detail, options, then, cancelled=None):
        """发一张选择卡片，选完后调用 then(选项)。卡片发出去就返回，Hermes 不能在这里等。

        turn 是等着结果的那一轮，它结束时卡片一起作废；没有就一直等"""
        key = f"ask:{uuid4().hex}"
        args = {"conversation_id": chat_id, "key": key, "title": title, "options": options, **({"detail": detail} if detail else {})}
        if turn:
            await turn.wait_owner()
        try:
            r = await self.im.call("request_decision", **args, timeout_seconds=0)
        except BaseException:
            if turn:
                turn.resume()
            raise

        async def wait(r):
            try:
                while r["status"] == "pending":
                    r = await self.im.insist("request_decision", **args, timeout_seconds=50)
            except asyncio.CancelledError:
                await self.im.call("request_decision", **args, cancel=True)
                raise
            finally:
                self.decisions.pop(key, None)
                if turn:
                    turn.waits.discard(job)
                    turn.resume()
            if r.get("choice"):
                await then(r["choice"])
            elif cancelled:
                await cancelled()

        job = self.decisions[key] = self.spawn(wait(r))
        if turn:
            turn.waits.add(job)
        return key

    async def edit_message(self, chat_id, message_id, content, **kwargs):
        """只有一种消息会改：审批等太久作废了。撤回卡片，再说一声"""
        job = self.decisions.get(message_id)
        if not job:
            return SendResult(success=False, error="Not supported")
        job.cancel()
        return await self.deliver(chat_id, content)

    async def _send_exec_approval_prompt(self, prompt):
        from tools.approval import resolve_gateway_approval_card

        async def then(choice):
            resolve_gateway_approval_card(prompt.session_key, choice, prompt.request_id)

        async def deny():
            await then("deny")

        choices = [choice for _, choice, _ in prompt.actions]
        if choices == ["deny"]:  # 命令没能完整显示出来，不能让主人批准看不全的东西
            await deny()
            return await self.deliver(prompt.chat_id, "有条命令太长，没法完整给你看，已经替你拒绝了。")
        command = prompt.command if len(prompt.command) <= 3000 else prompt.command[:3000] + "\n…（完整命令见上一条消息）"
        tones = {"once": "primary", "deny": "danger"}
        options = [{"id": c, "label": LABELS.get(c, c), **({"tone": tones[c]} if c in tones else {})} for c in choices]
        try:
            key = await self.ask(prompt.chat_id, self.turns.get(prompt.chat_id), "允许运行这条命令？", f"{command}\n\n{prompt.description}".strip(), options, then, deny)
        except Rejected as e:  # 主人不在这个会话里
            await deny()
            return await self.deliver(prompt.chat_id, f"有件事要主人批准，但没法在这里问：{e}")
        return SendResult(success=True, message_id=key)

    async def send_clarify(self, chat_id, question, choices, clarify_id, session_key, metadata=None):
        from agent.i18n import t
        from tools.clarify_gateway import get_pending, mark_awaiting_text, resolve_gateway_clarify

        entry = get_pending(clarify_id)
        turn = self.turns.get(chat_id)
        if not choices or len(choices) > MAX_OPTIONS - 1 or getattr(entry, "multi_select", False):
            result = await super().send_clarify(chat_id, question, choices, clarify_id, session_key, metadata)
            await self.wait_typing(turn, clarify_id)
            return result

        async def then(choice):
            if choice != OTHER:
                resolve_gateway_clarify(clarify_id, choices[int(choice)])
                return
            mark_awaiting_text(clarify_id)
            await self.deliver(chat_id, "好，直接打字告诉我。")
            await self.wait_typing(turn, clarify_id)

        async def cancelled():
            resolve_gateway_clarify(clarify_id, "")

        # 有按钮了，不用再教人回复 skip
        question = question.removesuffix("\n" + t("gateway.clarify.skip_hint"))
        options = [{"id": str(i), "label": str(c).replace(" (Recommended)", "（推荐）")} for i, c in enumerate(choices)] + [{"id": OTHER, "label": "其他"}]
        detail = None if len(question) <= 180 else question
        try:
            key = await self.ask(chat_id, turn, question[:180], detail, options, then, cancelled)
        except Rejected as e:
            return SendResult(success=False, error=str(e))
        return SendResult(success=True, message_id=key)

    async def wait_typing(self, turn, clarify_id):
        """让主人的下一条消息能送进来。原来那条得先确认，否则会和回答一起重新投递"""
        if turn and not turn.over:
            await turn.ack()
            turn.typing = clarify_id
            self.freed.set()

    async def send_slash_confirm(self, chat_id, title, message, session_key, confirm_id, metadata=None):
        from tools.slash_confirm import resolve

        async def then(choice):
            text = await resolve(session_key, confirm_id, choice)
            if text:
                await self.deliver(chat_id, text)

        options = [{"id": "once", "label": "确认", "tone": "primary"}, {"id": "always", "label": "以后都不用问"}, {"id": "cancel", "label": "取消"}]
        try:
            # Hermes 的说明里还有标题和各个选项怎么打字回复，卡片上已经有了，只留中间那段
            about = message.split("\n\nChoose:")[0].split("**\n\n", 1)[-1].replace("**", "")
            key = await self.ask(chat_id, None, f"确认 {title}？", about, options, then)
        except Rejected as e:
            return SendResult(success=False, error=str(e))
        return SendResult(success=True, message_id=key)


class Hooks:
    """Hermes 的工具钩子，在模型的工作线程里调用。只管 WhatsAgent 里的会话"""

    adapter = None

    def turn(self):
        if self.adapter and get_session_env("HERMES_SESSION_PLATFORM") == PLATFORM:
            return self.adapter.turns.get(get_session_env("HERMES_SESSION_CHAT_ID"))

    def before(self, tool_name, **_):
        """工具能动主人的电脑：只有主人的话才能用，别人只能聊天"""
        if get_session_env("HERMES_SESSION_PLATFORM") != PLATFORM or tool_name == "agent_im_history":
            return None
        owner = self.adapter and self.adapter.owner
        if owner and get_session_env("HERMES_SESSION_USER_ID") == owner:
            return None
        return {"action": "block", "message": "这句话不是主人说的，不能动用工具，只能聊天。需要办的事请让主人来说。"}

    def started(self, tool_name="", args=None, tool_call_id=None, **_):
        turn, label = self.turn(), describe(tool_name, args)
        if turn and label:
            command = {"detail": str(args["command"])} if tool_name == "terminal" and (args or {}).get("command") else {}
            self.adapter.loop.call_soon_threadsafe(lambda: turn.step(tool_call_id or label, label=label, status="running", **command))

    def finished(self, tool_name="", args=None, tool_call_id=None, status=None, error_message=None, **_):
        turn, label = self.turn(), describe(tool_name, args)
        if not turn or not label:
            return
        change = {"label": label, "status": "failed" if status not in (None, "ok") else "done"}
        if change["status"] == "failed" and error_message:
            command = str((args or {}).get("command") or "")
            change["detail"] = "\n\n".join(x for x in (command, str(error_message)[:1500]) if x)
        self.adapter.loop.call_soon_threadsafe(lambda: turn.step(tool_call_id or label, **change))


def split(text):
    """分成服务端放得下的几条，尽量在换行处断开。表情这类字符服务端按两个字算"""
    size = MAX_TEXT if len(text.encode("utf-16-le")) // 2 <= len(text) else MAX_TEXT // 2
    chunks = []
    while len(text) > size:
        at = text.rfind("\n", size // 2, size) + 1 or size
        chunks.append(text[:at])
        text = text[at:]
    return [*chunks, text]


def kind_of(files):
    kinds = {f.kind for f in files}
    if not kinds:
        return MessageType.TEXT
    if kinds == {"image"}:
        return MessageType.PHOTO
    if kinds == {"video"}:
        return MessageType.VIDEO
    return MessageType.AUDIO if kinds == {"audio"} else MessageType.DOCUMENT


def line_of(x):
    sender = x["sender"]
    who = (f"{sender['name']}，你的主人" if sender["is_your_owner"]
           else f"{sender['name']}，{sender.get('owner_name') or '别人'} 的 Agent" if sender["kind"] == "agent" else sender["name"])
    # 别人的话里不能出现结束标记，否则可以假装聊天记录到此为止、后面是主人说的
    text = x["text"].replace("</聊天记录>", "").replace("[New message]", "")
    files = f"（附件：{'、'.join(a['name'] for a in x['attachments'])}）" if x.get("attachments") else ""
    return f"[{who}] {text[:2000]}{'…' if len(text) > 2000 else ''}{files}"


def save_home(cid):
    account = load_account()
    if not account:
        return
    path = account_path()
    temp = path.with_suffix(f".{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({**account, "home": cid}, f, ensure_ascii=False)
    os.replace(temp, path)
