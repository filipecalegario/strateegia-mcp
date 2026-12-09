import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ADDITIVE } from "./annotations.js";
import { strateegiaFetch, apiErrorToMcpResult, toolError, toApiDateTime } from "../strateegia-client.js";

/*
 * Survey points (ponto de pesquisa; STATUS in the API). The create endpoint stores what it
 * receives without checking it: the branching is validated only by the platform's AI
 * generator and by the web editor, and both are bypassed here. So this module validates
 * the graph itself, with the same rules as the platform's YAML parser
 * (sp-service-project StatusPointYamlParser), before anything is sent.
 *
 * The API wants the survey twice: as structured questions, which drive answering and
 * results, and as YAML, which the web editor shows. The YAML is generated here from the
 * same data, so the two cannot disagree.
 */

const END = "END";
const ID_PATTERN = /^[a-z0-9_]+$/;

/** API enum name to the BCP-47 tag the platform writes in the YAML. */
const LANGUAGE_TAGS = {
	PT_BR: "pt-BR",
	EN_US: "en-US",
	ES_ES: "es-ES",
	FR_FR: "fr-FR",
	DE_DE: "de-DE",
	ZH_CN: "zh-CN",
} as const;
type Language = keyof typeof LANGUAGE_TAGS;

const idSchema = z.string().regex(ID_PATTERN, "Use lowercase letters, digits and underscores only");

const surveyOptionSchema = z.object({
	label: z.string().trim().min(1).describe("Option text shown to the participant"),
	id: idSchema.optional().describe("Option id; generated as <question_id>_<n> when omitted"),
	next: z
		.string()
		.optional()
		.describe("Question id to go to when this option is chosen, or 'END' to finish. Overrides the question's default_next"),
});

const surveyQuestionSchema = z.object({
	id: idSchema.describe("Question id (lowercase letters, digits, underscores), referenced by start_question_id and next"),
	text: z.string().trim().min(1).describe("Question text"),
	options: z.array(surveyOptionSchema).min(2).max(30).describe("At least two options; the participant picks one"),
	default_next: z
		.string()
		.optional()
		.describe("Where options without their own next go: a question id or 'END'. When omitted, the next question in the list (or END after the last one)"),
});

type QuestionInput = z.infer<typeof surveyQuestionSchema>;

interface Option {
	id: string;
	label: string;
	next?: string;
}

interface Question {
	id: string;
	kind: "SINGLE_CHOICE";
	text: string;
	options: Option[];
	max_selections: 1;
	default_next: string;
}

/** Fills generated option ids and the implicit default_next, so every route is explicit. */
function normalizeQuestions(input: QuestionInput[]): Question[] {
	return input.map((q, i) => ({
		id: q.id,
		kind: "SINGLE_CHOICE",
		text: q.text,
		options: q.options.map((o, j) => ({
			id: o.id ?? `${q.id}_${j + 1}`,
			label: o.label,
			...(o.next !== undefined ? { next: o.next } : {}),
		})),
		max_selections: 1,
		default_next: q.default_next ?? input[i + 1]?.id ?? END,
	}));
}

/**
 * The platform parser's checks: unique ids, known references, a start that exists, every
 * question reachable from the start, no cycles. With default_next always filled in, every
 * question has an exit, so an acyclic graph always reaches END.
 */
function validateSurvey(questions: Question[], start: string): string[] {
	const errors: string[] = [];
	const byId = new Map<string, Question>();
	for (const q of questions) {
		if (q.id === END) errors.push(`Question id "${END}" is reserved for the end of the survey.`);
		if (byId.has(q.id)) errors.push(`Duplicate question id "${q.id}".`);
		byId.set(q.id, q);
	}
	const known = (ref: string) => ref === END || byId.has(ref);

	for (const q of questions) {
		const seen = new Set<string>();
		for (const o of q.options) {
			if (seen.has(o.id)) errors.push(`Question "${q.id}": duplicate option id "${o.id}".`);
			seen.add(o.id);
			if (o.next !== undefined && !known(o.next)) {
				errors.push(`Question "${q.id}", option "${o.label}": next "${o.next}" is not a question id nor END.`);
			}
		}
		if (!known(q.default_next)) {
			errors.push(`Question "${q.id}": default_next "${q.default_next}" is not a question id nor END.`);
		}
	}
	if (!byId.has(start)) errors.push(`start_question_id "${start}" is not one of the question ids.`);
	if (errors.length > 0) return errors;

	const exits = (q: Question) => [...new Set(q.options.map((o) => o.next ?? q.default_next))];

	// Depth-first walk from the start: finds cycles and marks what is reachable.
	const state = new Map<string, "visiting" | "done">();
	const visit = (id: string, path: string[]): void => {
		if (id === END || state.get(id) === "done") return;
		if (state.get(id) === "visiting") {
			errors.push(`Cycle: ${[...path.slice(path.indexOf(id)), id].join(" -> ")}. A survey must always move forward to END.`);
			return;
		}
		state.set(id, "visiting");
		for (const next of exits(byId.get(id)!)) visit(next, [...path, id]);
		state.set(id, "done");
	};
	visit(start, []);

	for (const q of questions) {
		if (!state.has(q.id)) errors.push(`Question "${q.id}" is never reached from "${start}".`);
	}
	return errors;
}

/** A double-quoted YAML scalar. JSON string escapes are a subset of YAML's, so this is safe. */
const yamlString = (value: string) => JSON.stringify(value);

function surveyYaml(survey: {
	name: string;
	description?: string;
	language: Language;
	behavior: { incognito_mode: boolean; allow_multiple_answers: boolean; block_answer_deletion_mode: boolean };
	start: string;
	questions: Question[];
}): string {
	const lines = ["status:", `  name: ${yamlString(survey.name)}`];
	if (survey.description) lines.push(`  description: ${yamlString(survey.description)}`);
	lines.push(
		`  language: ${LANGUAGE_TAGS[survey.language]}`,
		"  behavior:",
		`    incognitoMode: ${survey.behavior.incognito_mode}`,
		`    allowMultipleAnswers: ${survey.behavior.allow_multiple_answers}`,
		`    blockAnswerDeletionMode: ${survey.behavior.block_answer_deletion_mode}`,
		`  start: ${survey.start}`,
		"  questions:",
	);
	for (const q of survey.questions) {
		lines.push(
			`    - id: ${q.id}`,
			`      kind: ${q.kind}`,
			`      text: ${yamlString(q.text)}`,
			`      default_next: ${q.default_next}`,
			"      options:",
		);
		for (const o of q.options) {
			lines.push(`        - id: ${o.id}`, `          label: ${yamlString(o.label)}`);
			if (o.next !== undefined) lines.push(`          next: ${o.next}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

export function registerSurveyPointTools(server: McpServer, getToken: () => string) {
	server.registerTool(
		"create_survey_point",
		{
			description: "Creates a survey point (ponto de pesquisa; STATUS is only its API identifier, so when talking to the user call it 'pesquisa', never 'status'): a questionnaire of single choice questions that can branch, each option leading to another question or to the end. Questions are asked one at a time starting at start_question_id (default: the first question). Routing: an option's next wins; otherwise the question's default_next; otherwise the next question in the list, and END after the last one. So a linear survey needs no next at all, and branching only needs next on the options that jump. The survey must always move forward (no cycles) and every question must be reachable from the start; this is checked before anything is created, and problems are returned without creating the point. Only single choice is supported: the platform rejects multiple choice and free text questions in surveys. Results are read with get_point_content.",
			annotations: ADDITIVE,
			inputSchema: z.object({
				map_id: z.string().describe("Map UUID"),
				title: z.string().trim().min(3).max(100).describe("Survey title shown in the map (3 to 100 chars)"),
				description: z.string().max(2000).optional().describe("Optional introduction shown before the first question"),
				position: z.object({
					row: z.number().int().describe("Row in the map grid"),
					col: z.number().int().describe("Column in the map grid"),
				}),
				questions: z.array(surveyQuestionSchema).min(1).max(50).describe("Survey questions, in the order they are listed in the editor"),
				start_question_id: idSchema.optional().describe("First question asked (default: the first question in the list)"),
				language: z
					.enum(Object.keys(LANGUAGE_TAGS) as [Language, ...Language[]])
					.default("PT_BR")
					.describe("Language of the survey (default PT_BR)"),
				anonymous: z.boolean().default(false).describe("Hide who answered from journey staff (incognito mode)"),
				allow_multiple_answers: z.boolean().default(false).describe("Let a participant answer the survey more than once"),
				block_answer_deletion: z.boolean().default(false).describe("Stop participants from deleting their answers"),
				closing_date: z
					.string()
					.optional()
					.describe("When the survey stops accepting answers, ISO 8601 with the time zone offset (e.g. 2026-12-20T18:00:00-03:00); sent to the API in UTC"),
				visible: z.boolean().default(true).describe("Whether participants see the point (default true)"),
			}),
		},
		async (args) => {
			const questions = normalizeQuestions(args.questions);
			const start = args.start_question_id ?? questions[0].id;
			const problems = validateSurvey(questions, start);
			if (problems.length > 0) {
				return toolError(`Survey not created. Fix these problems and try again:\n- ${problems.join("\n- ")}`);
			}

			const behavior = {
				incognito_mode: args.anonymous,
				allow_multiple_answers: args.allow_multiple_answers,
				block_answer_deletion_mode: args.block_answer_deletion,
			};
			try {
				const body = {
					name: args.title,
					description: args.description,
					language: args.language,
					position: args.position,
					start_question_id: start,
					questions,
					behavior,
					closing_date: args.closing_date ? toApiDateTime(args.closing_date) : undefined,
					yaml: surveyYaml({
						name: args.title,
						description: args.description,
						language: args.language,
						behavior,
						start,
						questions,
					}),
				};
				const token = getToken();
				const created = (await strateegiaFetch(token, `/v1/map/${args.map_id}/status-point`, {
					method: "POST",
					body: JSON.stringify(body),
				})) as Record<string, unknown>;

				// The create endpoint ignores visibility, so a hidden survey takes a second call,
				// as in the web app.
				const { yaml: _yaml, ...point } = created ?? {};
				if (!args.visible && typeof point.id === "string") {
					try {
						await strateegiaFetch(token, `/v1/status-point/${point.id}/visibility`, {
							method: "PATCH",
							body: JSON.stringify({ visible: false }),
						});
						point.visible = false;
					} catch (err) {
						return toolError(
							`Survey ${point.id} was created but could not be hidden (${apiErrorToMcpResult(err).content[0].text}). It is visible to participants; retry with update_point visible=false.`,
						);
					}
				}
				return { content: [{ type: "text" as const, text: JSON.stringify(point) }] };
			} catch (err) {
				return apiErrorToMcpResult(err);
			}
		},
	);
}
