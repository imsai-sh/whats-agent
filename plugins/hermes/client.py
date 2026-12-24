"""WhatsAgent 服务端的客户端：读配对信息、调用 MCP 工具。只用标准库。"""
import asyncio
import hashlib
import json
import platform
import re
import subprocess
import threading
import urllib.error
import urllib.parse
import urllib.request
from functools import lru_cache

from hermes_constants import get_hermes_home


class Rejected(Exception):
    """服务端明确拒绝了这次操作，重试也没用"""


class Revoked(Exception):
    """主人在 WhatsAgent 里移除了这个 Agent"""


def account_path():
    return get_hermes_home() / "agent-im.json"


def load_account():
    path = account_path()
    return json.loads(path.read_text()) if path.exists() else None


@lru_cache(maxsize=1)
def machine_name():
    """这台机器的名字，只给主人看。机器上装了 WhatsAgent 的接入程序时，以它报的为准"""
    if platform.system() == "Darwin":
        try:
            name = subprocess.run(["/usr/sbin/scutil", "--get", "ComputerName"], capture_output=True, text=True, timeout=5).stdout.strip()
            if name:
                return name
        except (OSError, subprocess.SubprocessError):
            pass  # 没设置过电脑名，用主机名
    return re.sub(r"^iZ\w+Z$", "阿里云服务器", platform.node().split(".")[0])


@lru_cache(maxsize=1)
def machine_id():
    """这台机器的标识，服务端靠它知道和接入程序在同一台机器上。算法和 packages/bridge/src/host.ts 保持一致"""
    return hashlib.sha256(f"whatsagent {_identify()}".encode()).hexdigest()[:32]


def _identify():
    if platform.system() == "Darwin":
        try:
            out = subprocess.run(["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], capture_output=True, text=True, timeout=5).stdout
            found = re.search(r'"IOPlatformUUID" = "([^"]+)"', out)
            if found:
                return found[1]
        except (OSError, subprocess.SubprocessError):
            pass  # 查不到就用主机名
    try:
        with open("/etc/machine-id", encoding="utf-8") as f:
            machine = f.read().strip()
    except OSError:
        machine = ""  # 不是每个系统都有
    return f"{machine} {platform.node().lower()}"


def raw(account, name, args, timeout=75):
    """返回工具给的全部内容块"""
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
    request = urllib.request.Request(account["mcp_url"], json.dumps(payload).encode(), {
        "Authorization": "Bearer " + account["token"], "Content-Type": "application/json", "Accept": "application/json",
        "X-Agent-Machine": urllib.parse.quote(machine_name()), "X-Agent-Machine-Id": machine_id(),
    })
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            rpc = json.load(response)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            raise Revoked("已在 WhatsAgent 里被移除") from None
        raise
    if "error" in rpc:
        raise Rejected(rpc["error"]["message"])
    result = rpc["result"]
    if result.get("isError"):
        raise Rejected(result["content"][0]["text"])
    return result["content"]


def call(account, name, **args):
    return json.loads(raw(account, name, args)[0]["text"])


async def in_thread(fn, *args):
    """在守护线程里跑阻塞调用。不用线程池：长轮询可能要挂几十秒，不能拖住 Gateway 退出"""
    loop = asyncio.get_running_loop()
    future = loop.create_future()

    def settle(method, value):
        if not future.done():
            method(value)

    def work():
        try:
            method, value = future.set_result, fn(*args)
        except Exception as e:
            method, value = future.set_exception, e
        try:
            loop.call_soon_threadsafe(settle, method, value)
        except RuntimeError:
            pass  # Gateway 已经退出

    threading.Thread(target=work, daemon=True, name="agent-im").start()
    return await future


class Client:
    def __init__(self, account):
        self.account = account

    async def raw(self, name, **args):
        return await in_thread(raw, self.account, name, args)

    async def call(self, name, **args):
        return json.loads((await self.raw(name, **args))[0]["text"])

    async def insist(self, name, **args):
        """断网或服务器重启时一直重试，直到成功、被拒绝或取消。只用于重复调用也没问题的操作"""
        wait = 1
        while True:
            try:
                return await self.call(name, **args)
            except (Rejected, Revoked):
                raise
            except Exception:
                await asyncio.sleep(wait)
                wait = min(wait * 2, 30)
