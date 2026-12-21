"""把 pi --mode json 的事件流压成几行：调了哪些工具、参数是什么、最后说了什么。"""
import json
import sys

tools = []
final_text = []
errors = []
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        continue
    kind = event.get("type")
    if kind == "tool_execution_start":
        tools.append((event.get("toolName"), event.get("args"), "start"))
    elif kind == "tool_execution_end":
        tools.append((event.get("toolName"), None, f"end isError={event.get('isError')} {event.get('durationMs')}ms"))
    elif kind == "message_end":
        message = event.get("message") or {}
        if message.get("role") == "assistant":
            for block in message.get("content") or []:
                if block.get("type") == "text" and block.get("text", "").strip():
                    final_text.append(block["text"])
            if message.get("stopReason") == "error" or message.get("errorMessage"):
                errors.append(message.get("errorMessage") or message.get("error"))
    elif kind in ("agent_end", "agent_settled"):
        print(f"[{kind}] aborted={event.get('aborted')} willRetry={event.get('willRetry')}")

print(f"工具事件 {len(tools)} 条：")
for name, args, state in tools:
    if args is not None:
        print(f"  -> {name} args={json.dumps(args, ensure_ascii=False)}")
    else:
        print(f"  <- {name} {state}")
print("最后的话：")
for text in final_text[-2:]:
    print("  " + text.replace("\n", "\n  ")[:1200])
if errors:
    print("错误：", errors)
