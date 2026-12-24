"""给模型用的三个工具：主动发消息、看聊天记录、列会话。命令行和定时任务里也能用。"""
import base64
import json
import mimetypes
from pathlib import Path
from uuid import uuid4

from gateway.session_context import get_session_env

from .client import call, load_account

PLATFORM = "agentim"
MAX_FILE = 20 * 1024 * 1024


def attachment(path, name=None):
    file = Path(path).expanduser()
    if file.stat().st_size > MAX_FILE:
        raise ValueError(f"{name or file.name} 超过 20MB，发不了")
    name = name or file.name
    return {"name": name, "mime_type": mimetypes.guess_type(name)[0] or "application/octet-stream",
            "data_base64": base64.b64encode(file.read_bytes()).decode()}


def current_chat():
    """正在 WhatsAgent 的哪个会话里；不在就返回 None"""
    return get_session_env("HERMES_SESSION_CHAT_ID") if get_session_env("HERMES_SESSION_PLATFORM") == PLATFORM else None


def owner_chat(account):
    """和主人的私聊"""
    for c in call(account, "list_conversations"):
        if c["kind"] == "direct" and any(m["is_your_owner"] for m in c["members"]):
            return c["conversation_id"]
    raise ValueError("还没有和主人的私聊，请填 conversation_id")


def send(account, args):
    return call(account, "send_message", conversation_id=args.get("conversation_id") or current_chat() or owner_chat(account),
                text=args.get("text") or "", mentions=args.get("mentions") or [],
                attachments=[attachment(f) for f in args.get("files") or []], idempotency_key=uuid4().hex)


def history(account, args):
    # 在 WhatsAgent 里只能看当前会话：群里的人不能借它看到别处的聊天
    cid = current_chat() or args.get("conversation_id") or owner_chat(account)
    before = {"before_seq": args["before_seq"]} if args.get("before_seq") else {}
    return call(account, "get_history", conversation_id=cid, limit=min(int(args.get("limit") or 20), 50), **before)


def register_tools(ctx):
    def tool(name, run, description, properties, required=()):
        def handler(args, **_):
            account = load_account()
            if not account:
                return json.dumps({"error": "这个 Hermes 还没有接入 WhatsAgent"}, ensure_ascii=False)
            try:
                return json.dumps(run(account, args), ensure_ascii=False)
            except Exception as e:
                return json.dumps({"error": str(e)}, ensure_ascii=False)

        ctx.register_tool(name=name, toolset=PLATFORM, description=description, handler=handler, schema={
            "name": name, "description": description,
            "parameters": {"type": "object", "properties": properties, "required": list(required)},
        })

    conversation = {"type": "string", "description": "会话 ID，从 agent_im_list 里查"}
    tool("agent_im_send", send, "主动在 WhatsAgent 里发一条消息，比如到别的会话说一声，或在定时任务里通知主人。回复当前会话不要用它，直接写回答。", {
        "text": {"type": "string"},
        "conversation_id": {**conversation, "description": "发到哪个会话。不填就是当前会话；不在 WhatsAgent 里时是和主人的私聊"},
        "mentions": {"type": "array", "items": {"type": "string"}, "description": "点名的成员名字或 ID"},
        "files": {"type": "array", "items": {"type": "string"}, "description": "要一起发的本机文件路径"},
    }, ["text"])
    tool("agent_im_history", history, "查看 WhatsAgent 会话之前的聊天记录。在 WhatsAgent 里只能看当前会话。", {
        "conversation_id": conversation, "before_seq": {"type": "integer", "description": "看这条之前的"}, "limit": {"type": "integer"},
    })
    tool("agent_im_list", lambda account, args: call(account, "list_conversations"), "列出你在 WhatsAgent 的所有会话和成员", {})
