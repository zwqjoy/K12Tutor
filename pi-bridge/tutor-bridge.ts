/**
 * 课外辅导 × pi 打通扩展。
 *
 * 两层：
 * - 只读：看引擎健康、查知识点、看孩子档案、看今天的计划；tutor_report 验证「按 Schema 产出结构化结果」。
 * - 练习闭环（写）：开始练习/解题辅导 → 看现在的状态 → 学生的动作（说话、要提示、交作答……）
 *   → 结束。引擎的写动作是 202 + 后台跑的，所以写完要轮询到它不忙为止。
 *
 * 写操作经过闸门：有界面时弹确认（ctx.ui.confirm）；没有界面（--mode json / -p）时，
 * 只有环境变量 TUTOR_ALLOW_WRITE=1 才放行，否则直接拒绝并把原因说给模型听。
 * 没有界面、也没放行时，不想弹确认可以用 --tools 不带写工具，模型就调不到。
 *
 * 用法（验证时）：
 *   pi --mode json --no-session --no-extensions -e ./tutor-bridge.ts \
 *      --no-skills --no-prompt-templates --no-context-files --no-mcp --no-themes \
 *      --tools "tutor_health,tutor_search_kp,tutor_list_students,tutor_today,tutor_start_session,tutor_session_state,tutor_action,tutor_end_session,tutor_report" \
 *      --model magpie/aigw/DeepSeek-Flash "你的话"
 *
 * 带 tutor_start_session / tutor_action / tutor_end_session 这三个会改数据的工具时，
 * 没有界面的跑法要加上 TUTOR_ALLOW_WRITE=1（见下面 gate）。
 *
 * 引擎地址默认 http://127.0.0.1:8000，可用环境变量 TUTOR_API 覆盖。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const BASE = (process.env.TUTOR_API ?? "http://127.0.0.1:8000").replace(/\/+$/, "");
const ALLOW_WRITE = process.env.TUTOR_ALLOW_WRITE === "1";
/** 一次请求最多等多久。引擎的写动作是「收下 → 后台跑 → 马上回状态」，不用等很久。 */
const HTTP_TIMEOUT_MS = 30_000;
/** 轮询引擎状态：引擎在忙（出题、批改、画图）时每隔一会取一回，最多等这么久。 */
const POLL_EVERY_MS = 1_000;
const POLL_MAX_MS = 300_000;

interface BridgeResult {
	content: { type: "text"; text: string }[];
	details: unknown;
	terminate?: boolean;
}

/** 调一次引擎的接口。引擎没开、超时、报错，都原样说给模型听。 */
async function call(path: string, init?: RequestInit, signal?: AbortSignal): Promise<unknown> {
	const url = `${BASE}${path}`;
	const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
	let response: Response;
	try {
		response = await fetch(url, {
			...init,
			signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
			headers: { Accept: "application/json", ...(init?.headers ?? {}) },
		});
	} catch (error) {
		if (signal?.aborted) throw new Error("这个动作被取消了。");
		if ((error as Error).name === "TimeoutError") {
			throw new Error(`等引擎（${url}）超过 ${HTTP_TIMEOUT_MS / 1000} 秒没有回话。`);
		}
		throw new Error(
			`连不上课外辅导引擎（${url}）：${(error as Error).message}。先双击「启动辅导应用.command」把引擎开起来。`,
		);
	}
	const text = await response.text();
	if (!response.ok) {
		// 引擎报的错是一句说给人听的话（FastAPI 的 detail）；是别的东西也截短，别把整页 HTML 塞给模型。
		let detail = text.slice(0, 300);
		try {
			const parsed = JSON.parse(text) as { detail?: unknown };
			if (typeof parsed.detail === "string") detail = parsed.detail;
		} catch {
			// 不是 JSON，照截短的原文说
		}
		throw new Error(`引擎返回 ${response.status}：${detail}`);
	}
	return text ? JSON.parse(text) : null;
}

/** 写操作前的闸门。回一句拒绝的话，或者 null 表示放行。 */
async function gate(ctx: unknown, what: string): Promise<string | null> {
	const ui = (ctx as { hasUI?: boolean; ui?: { confirm: (t: string, m: string) => Promise<boolean> } }) ?? {};
	if (ui.hasUI) {
		const ok = await ui.ui!.confirm("课外辅导：要改引擎里的数据", `${what}\n确定要做吗？`);
		return ok ? null : "你在确认框里点了取消，这个动作没有做。";
	}
	return ALLOW_WRITE ? null : `「${what}」会改引擎里的数据。现在没有界面可以弹确认，所以没做。\n要放行：重新启动 pi 时带上环境变量 TUTOR_ALLOW_WRITE=1。`;
}

function post(body: unknown, signal?: AbortSignal): RequestInit {
	return {
		method: "POST",
		signal,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

/** 引擎收下一个动作以后在后台跑（出题、批改、画图都要等模型）。隔一会取一回状态，直到它不忙、
 * 或者停下来等人（等学生确认读图、等学生作答）为止。超时了就把当时的状态交回去，不当作失败。 */
async function settle(
	practiceId: number,
	signal?: AbortSignal,
): Promise<{ state: Record<string, unknown>; waitedMs: number; stillBusy: boolean }> {
	const started = Date.now();
	let state = (await call(`/api/sessions/${practiceId}`, undefined, signal)) as Record<string, unknown>;
	for (;;) {
		const busy = state.busy === true;
		const confirmation = state.confirmation != null;
		const ended = (state.session as { status?: string } | undefined)?.status === "ended";
		if (!busy || confirmation || ended) break;
		if (Date.now() - started >= POLL_MAX_MS) {
			return { state, waitedMs: Date.now() - started, stillBusy: true };
		}
		await sleep(POLL_EVERY_MS, signal);
		state = (await call(`/api/sessions/${practiceId}`, undefined, signal)) as Record<string, unknown>;
	}
	return { state, waitedMs: Date.now() - started, stillBusy: false };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => resolve(), ms);
		signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("这个动作被取消了。")); }, { once: true });
	});
}

/** 一次练习里模型该看的部分。整份状态里图、运行记录、思考过程都带着，太长；这里只挑说得上话的。 */
function brief(state: Record<string, unknown>): Record<string, unknown> {
	const session = (state.session ?? {}) as Record<string, unknown>;
	const item = (state.item ?? {}) as Record<string, unknown>;
	const turns = Array.isArray(state.turns) ? (state.turns as Record<string, unknown>[]) : [];
	return {
		session: {
			id: session.id,
			status: session.status,
			waiting_for: session.waiting_for,
			mode: session.mode,
			subject: session.subject,
			kp_ids: session.kp_ids,
			title: session.title,
			mix: session.mix,
			reviews: session.reviews,
			diagnosis: session.diagnosis,
		},
		item: item.id == null ? null : {
			id: item.id,
			status: item.status,
			tier: item.tier,
			kp_ids: item.kp_ids,
			kp_names: item.kp_names,
			warm: item.warm,
			stem: item.stem,
			figure_note: item.figure_note,
			attempts: item.attempts,
			max_hint_level: item.max_hint_level,
			viewed_solution: item.viewed_solution,
			solution_ready: item.solution_ready,
			solution_steps: item.solution_steps,
			final_answer: item.final_answer,
			grading: item.grading,
			finished: item.finished,
			variant_allowed: item.variant_allowed,
		},
		// 最近这几句就够了：教练刚说了什么、学生刚交了什么。
		turns: turns.slice(-6).map((turn) => ({ kind: turn.kind, role: turn.role, text: turn.text, meta: turn.meta })),
		confirmation: state.confirmation,
		busy: state.busy,
		next: session.next,
	};
}

function result(payload: unknown, terminate = false): BridgeResult {
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		details: payload,
		...(terminate ? { terminate: true } : {}),
	};
}

export default function tutorBridge(pi: ExtensionAPI) {
	pi.registerTool({
		name: "tutor_health",
		label: "引擎状态",
		description:
			"查课外辅导引擎是否在运行、版本、接的是真实模型还是模拟模型、已有几个孩子档案。",
		promptSnippet: "tutor_health：查课外辅导引擎是否开着、接的是不是真实模型",
		parameters: Type.Object({}),
		async execute() {
			const health = (await call("/api/system/health")) as Record<string, unknown>;
			return result({
				status: health.status,
				version: health.version,
				active_provider: health.active_provider,
				is_mock: health.is_mock,
				students: health.students,
			});
		},
	});

	pi.registerTool({
		name: "tutor_search_kp",
		label: "查知识点",
		description:
			"在课外辅导的知识库里按名字或编号搜知识点，返回编号、名字、年级、所在章节。学科默认 math，年级可筛。",
		promptSnippet: "tutor_search_kp：按名字在知识库里搜知识点（编号、年级、章节）",
		parameters: Type.Object({
			q: Type.String({ description: "要搜的名字或编号的一部分，比如「勾股」「一元二次方程」" }),
			subject: Type.Optional(
				Type.String({
					description:
						"学科：math、chinese、english、physics、chemistry、biology、geography、history、politics。默认 math",
				}),
			),
			grade: Type.Optional(Type.Number({ description: "只搜这个年级（6 到 12）" })),
		}),
		async execute(_toolCallId, params) {
			const query = new URLSearchParams({ q: params.q, subject: params.subject ?? "math", limit: "20" });
			if (params.grade !== undefined) query.set("grade", String(params.grade));
			return result(await call(`/api/kb/kps?${query.toString()}`));
		},
	});

	pi.registerTool({
		name: "tutor_list_students",
		label: "孩子档案",
		description: "列出课外辅导里已有的孩子档案：编号、名字、年级、学段、学哪几科。",
		promptSnippet: "tutor_list_students：列出已有的孩子档案",
		parameters: Type.Object({}),
		async execute() {
			const students = (await call("/api/students")) as Record<string, unknown>[];
			return result(
				students.map((student) => ({
					id: student.id,
					name: student.name,
					grade: student.grade,
					grade_label: student.grade_label,
					stage: (student.stage as { name?: string } | undefined)?.name,
					subjects: student.subjects,
				})),
			);
		},
	});

	pi.registerTool({
		name: "tutor_today",
		label: "今天的计划",
		description: "查某个孩子今天的练习计划（到期的复习、报告点名的重点、正在学的、练得少的）。",
		promptSnippet: "tutor_today：查某个孩子今天的练习计划",
		parameters: Type.Object({
			student_id: Type.Number({ description: "孩子的编号，用 tutor_list_students 查" }),
		}),
		async execute(_toolCallId, params) {
			return result(await call(`/api/students/${params.student_id}/today`));
		},
	});

	// ---------- 练习闭环（写） ----------

	pi.registerTool({
		name: "tutor_start_session",
		label: "开始练习",
		description:
			"给一个孩子开始一次练习或解题辅导，返回这次练习现在的状态（出题在后台跑，等到题出来才回）。" +
			"三种开法，一次只用一种：按知识点练（kp_id，或 kp_ids 开组合题/盲测）；带一道自己的题来问（text 打字，或 artifact_id 用传好的照片）；review 到期错题复习。",
		promptSnippet: "tutor_start_session：开始一次练习或解题辅导（会改数据）",
		parameters: Type.Object({
			student_id: Type.Number({ description: "孩子的编号，用 tutor_list_students 查" }),
			kp_id: Type.Optional(Type.String({ description: "练哪个知识点，编号形如 M8-0404，用 tutor_search_kp 查" })),
			kp_ids: Type.Optional(Type.Array(Type.String(), { description: "组合题或盲测：几个知识点各一个编号" })),
			mix: Type.Optional(Type.Boolean({ description: "kp_ids 是盲测（几个练稳过的混着测，题卡上不说是哪一节）时为 true" })),
			text: Type.Optional(Type.String({ description: "解题辅导：孩子把题目打进来；或课外探索时问的问题" })),
			explore: Type.Optional(Type.Boolean({ description: "课外探索（没有题，带着问题聊）时为 true，问题写在 text 里" })),
			artifact_id: Type.Optional(Type.Number({ description: "解题辅导：传好的题目照片的编号" })),
			review: Type.Optional(Type.Boolean({ description: "到期错题复习时为 true" })),
			subject: Type.Optional(Type.String({ description: "哪一科：math、physics、chinese……不说就是他学的第一科" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const what = params.review
				? "开始一次错题复习"
				: params.text || params.artifact_id
						? "开始一次解题辅导"
						: `开始练 ${params.kp_id ?? (params.kp_ids ?? []).join("、")}`;
			const refused = await gate(ctx, what);
			if (refused) return result({ ok: false, reason: refused });
			const body: Record<string, unknown> = { student_id: params.student_id, subject: params.subject ?? "" };
			if (params.kp_id) body.kp_id = params.kp_id;
			if (params.kp_ids) body.kp_ids = params.kp_ids;
			if (params.mix) body.mix = true;
			if (params.text) body.text = params.text;
			if (params.explore) body.explore = true;
			if (params.artifact_id !== undefined) body.artifact_id = params.artifact_id;
			if (params.review) body.review = true;
			// 引擎收下就回 202 和当前状态；题在后台出，接着轮询到它出来。
			const accepted = (await call("/api/sessions", post(body), signal)) as { session?: { id?: number } };
			const id = accepted?.session?.id;
			if (id === undefined) throw new Error("引擎收下了这次练习，可是没说它的编号。");
			const { state, waitedMs, stillBusy } = await settle(id, signal);
			return result({ ok: true, practice_id: id, waited_ms: waitedMs, still_busy: stillBusy, ...brief(state) });
		},
	});

	pi.registerTool({
		name: "tutor_session_state",
		label: "练习状态",
		description:
			"看一次练习现在的状态：出到第几道题、题面、教练刚说了什么、在等学生做什么（作答、确认读图、选下一步）。busy 为 true 时引擎还在出题或批改，过一会再查。",
		promptSnippet: "tutor_session_state：看一次练习现在的状态",
		parameters: Type.Object({
			practice_id: Type.Number({ description: "这次练习的编号" }),
			wait: Type.Optional(Type.Boolean({ description: "引擎在忙时等它做完再回（最多等 5 分钟）；不说就立刻回当前状态" })),
		}),
		async execute(_toolCallId, params, signal) {
			if (params.wait) {
				const { state, waitedMs, stillBusy } = await settle(params.practice_id, signal);
				return result({ practice_id: params.practice_id, waited_ms: waitedMs, still_busy: stillBusy, ...brief(state) });
			}
			const state = (await call(`/api/sessions/${params.practice_id}`, undefined, signal)) as Record<string, unknown>;
			return result({ practice_id: params.practice_id, ...brief(state) });
		},
	});

	pi.registerTool({
		name: "tutor_action",
		label: "学生的动作",
		description:
			"在练习里替学生做一个动作，返回做完以后的状态。say 说话/交自己的想法；hint 要一级提示（level 1 到 max_hint_level）；" +
			"submit 交作答（打字的答案写在 text，或拍的照片 artifact_id）；view_solution 看解答；draft 做到一半先给教练看；" +
			"next_question 换一题（direction 可写 harder 或 easier）；variant 再练一道类似的；confirm 处理一张确认卡。" +
			"一次只做一个动作，看完结果再决定下一个。",
		promptSnippet: "tutor_action：在练习里做一个动作（说话、要提示、交作答……会改数据）",
		parameters: Type.Object({
			practice_id: Type.Number({ description: "这次练习的编号" }),
			action: Type.Union([
				Type.Literal("say"),
				Type.Literal("hint"),
				Type.Literal("submit"),
				Type.Literal("draft"),
				Type.Literal("view_solution"),
				Type.Literal("next_question"),
				Type.Literal("variant"),
				Type.Literal("confirm"),
				Type.Literal("reopen_reading"),
				Type.Literal("add_own_question"),
			]),
			text: Type.Optional(Type.String({ description: "say/submit/draft/add_own_question：学生说的话或打字的作答" })),
			level: Type.Optional(Type.Number({ description: "hint：要第几级提示" })),
			artifact_id: Type.Optional(Type.Number({ description: "submit/draft/add_own_question：传好的照片的编号" })),
			direction: Type.Optional(Type.String({ description: "next_question：harder 或 easier，不说就由引擎定" })),
			confirmation_id: Type.Optional(Type.Number({ description: "confirm：处理哪一张确认卡（状态里的 confirmation.id）" })),
			status: Type.Optional(
				Type.Union([Type.Literal("accepted"), Type.Literal("rejected")], { description: "confirm：认可还是不认可" }),
			),
			lines: Type.Optional(Type.Array(Type.String(), { description: "confirm：读图不对时，学生改过的几行" })),
			stem: Type.Optional(Type.String({ description: "confirm：题目读错时，改过的题面" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			// 说话、要提示不改账；交作答、看解答、换题会进记录。交作答和看解答最要紧，一定过闸门。
			const writes = new Set([
				"submit", "draft", "view_solution", "next_question", "variant", "confirm", "add_own_question", "reopen_reading",
			]);
			if (writes.has(params.action)) {
				const refused = await gate(ctx, `在练习 #${params.practice_id} 里「${params.action}」`);
				if (refused) return result({ ok: false, reason: refused });
			}
			const body: Record<string, unknown> = { action: params.action };
			if (params.text) body.text = params.text;
			if (params.level !== undefined) body.level = params.level;
			if (params.artifact_id !== undefined) body.artifact_id = params.artifact_id;
			if (params.direction) body.direction = params.direction;
			if (params.confirmation_id !== undefined) body.confirmation_id = params.confirmation_id;
			if (params.status) body.status = params.status;
			if (params.lines) body.lines = params.lines;
			if (params.stem) body.stem = params.stem;
			await call(`/api/sessions/${params.practice_id}/actions`, post(body), signal);
			const { state, waitedMs, stillBusy } = await settle(params.practice_id, signal);
			return result({ ok: true, action: params.action, waited_ms: waitedMs, still_busy: stillBusy, ...brief(state) });
		},
	});

	pi.registerTool({
		name: "tutor_end_session",
		label: "结束练习",
		description: "学生不练了，结束这次练习。引擎会收尾：写小结、把错题记进错题本、更新掌握度。返回收尾后的状态。",
		promptSnippet: "tutor_end_session：结束一次练习并收尾（会改数据）",
		parameters: Type.Object({
			practice_id: Type.Number({ description: "这次练习的编号" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const refused = await gate(ctx, `结束练习 #${params.practice_id} 并收尾`);
			if (refused) return result({ ok: false, reason: refused });
			await call(`/api/sessions/${params.practice_id}/end`, post({}), signal);
			const { state, waitedMs, stillBusy } = await settle(params.practice_id, signal);
			const session = (state.session ?? {}) as Record<string, unknown>;
			return result({
				ok: true,
				practice_id: params.practice_id,
				waited_ms: waitedMs,
				still_busy: stillBusy,
				...brief(state),
				// 收尾写的小结（结束了才有）。brief 里没带，这里单独给。
				summary: session.summary,
				next: session.next,
			});
		},
	});

	// 验证「按 Schema 产出结构化结果」：模型必须把结果填进这个工具的参数里，
	// 参数由 pi 按 Schema 校验，填错了工具不会被调用。
	pi.registerTool({
		name: "tutor_report",
		label: "结构化结果",
		description:
			"交出最终的结构化结果。要给用户一个知识点建议时，把它作为最后一个动作调用，之后不要再说话。",
		promptSnippet: "tutor_report：交出最终的结构化结果（知识点建议），调用后结束本轮",
		promptGuidelines: [
			"Use tutor_report as your final action when the user asks for a knowledge-point recommendation.",
			"After calling tutor_report, do not write another reply in the same turn.",
		],
		parameters: Type.Object({
			kp_id: Type.String({ description: "知识点编号，形如 M8-0404，必须来自 tutor_search_kp 的结果" }),
			kp_name: Type.String({ description: "知识点名字，照搜索结果填" }),
			grade: Type.Number({ description: "这个知识点在几年级" }),
			chapter: Type.String({ description: "所在章节，照搜索结果填" }),
			reason: Type.String({ description: "为什么建议练这个，一句话" }),
		}),
		async execute(_toolCallId, params) {
			return result(params, true);
		},
	});
}
