// Engine: the JSON Schema for automations files (`<stateDir>/automations/
// general.yaml` and `types/<id>.yaml`). The same document ships as
// `packages/core/schemas/automations.schema.json` for editors (a unit test
// keeps the two identical); this module is what core validates against on
// load (one sub-schema per file scope, sharing the definitions).

import {
  AUTOMATION_INBOX_BUTTON_ACTIONS,
  BUILTIN_AUTOMATION_ACTIONS,
} from "../../contracts/automations.js";

const TEMPLATE = { type: "string", pattern: "^\\$\\{[\\s\\S]+\\}$" } as const;

const ID_PATTERN = "^[a-z0-9][a-z0-9-]*$";

export const AUTOMATIONS_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "https://github.com/finete/harbormaster/blob/main/packages/core/schemas/automations.schema.json",
  title: "Harbormaster automations file",
  description:
    "Board automation as event → condition → action. `general.yaml` holds the automations that belong to no type; `types/<id>.yaml` holds one task type (its stages) and the automations that move that type's tasks.",
  anyOf: [
    { $ref: "#/definitions/generalFile" },
    { $ref: "#/definitions/typeFile" },
  ],
  definitions: {
    generalFile: {
      type: "object",
      additionalProperties: false,
      required: ["automations"],
      properties: {
        automations: {
          type: "array",
          items: { $ref: "#/definitions/automation" },
        },
      },
    },
    typeFile: {
      type: "object",
      additionalProperties: false,
      required: ["id", "label", "folder", "needs", "stages"],
      properties: {
        id: {
          type: "string",
          pattern: ID_PATTERN,
          description: "The type id; the file is named <id>.yaml.",
        },
        label: { type: "string", minLength: 1, maxLength: 40 },
        description: { type: "string" },
        icon: {
          type: "string",
          minLength: 1,
          description: "A lucide icon name.",
        },
        folder: {
          enum: ["worktree", "pr-checkout", "in-place"],
          description:
            "Where its tasks run by default: their own worktree, a PR's head checkout, or in place.",
        },
        needs: {
          enum: ["branch", "pull-request", "nothing"],
          description:
            "What a task must already have to change to this type (otherwise: Continue as).",
        },
        defaults: {
          type: "object",
          additionalProperties: false,
          properties: {
            agent: { type: "string", minLength: 1 },
            model: { type: "string", minLength: 1 },
            thinking: {
              enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
            },
            prompt: { type: "string" },
          },
        },
        stages: {
          type: "array",
          minItems: 1,
          items: { $ref: "#/definitions/stage" },
          description:
            "Ordered. At least one in each of backlog, in-progress and done; exactly one in done.",
        },
        automations: {
          type: "array",
          items: { $ref: "#/definitions/automation" },
        },
      },
    },
    stage: {
      type: "object",
      additionalProperties: false,
      required: ["id", "label", "phase"],
      properties: {
        id: { type: "string", pattern: ID_PATTERN },
        label: { type: "string", minLength: 1, maxLength: 40 },
        phase: { enum: ["backlog", "in-progress", "waiting", "done"] },
        description: { type: "string" },
        behavior: {
          type: "string",
          minLength: 1,
          description:
            "A registered stage behavior: review, slack, deploy, author-response, or one an addon provides.",
        },
        prompt: { type: "string" },
        agent: { type: "string", minLength: 1 },
        model: { type: "string", minLength: 1 },
        startAgent: { type: "boolean" },
      },
    },
    automation: {
      type: "object",
      additionalProperties: false,
      required: ["id", "label", "on", "do"],
      properties: {
        id: {
          type: "string",
          pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$",
          description: "Unique within the file; shown in the audit log.",
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 40,
          description:
            "Required. Short name shown on the Automations page and with the automation's actions in the task's audit line and History (\"Needs changes\").",
        },
        description: {
          type: "string",
          description: "Free-form note about the automation.",
        },
        on: {
          description:
            "Event type(s): exact (`github.pr.mergedChanged`) or glob (`github.pr.*`; `*` = one segment, `**` = any).",
          oneOf: [
            { $ref: "#/definitions/eventPattern" },
            {
              type: "array",
              minItems: 1,
              items: { $ref: "#/definitions/eventPattern" },
            },
          ],
        },
        if: {
          type: "string",
          minLength: 1,
          description:
            "CEL over `event`, `task`, `facts`, `repo`; or `js:./file.mjs#fn` (a function in the automations dir returning a boolean).",
        },
        do: {
          type: "array",
          minItems: 1,
          items: { $ref: "#/definitions/action" },
        },
      },
    },
    eventPattern: {
      type: "string",
      pattern: "^[A-Za-z0-9*][A-Za-z0-9_.*-]*$",
    },
    jsRef: {
      type: "string",
      pattern: "^js:\\./[^#]+#[A-Za-z_$][A-Za-z0-9_$]*$",
    },
    template: TEMPLATE,
    action: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          anyOf: [
            {
              enum: [...BUILTIN_AUTOMATION_ACTIONS],
            },
            { $ref: "#/definitions/jsRef" },
          ],
        },
        with: { type: "object" },
      },
      allOf: [
        {
          if: { properties: { action: { const: "move" } } },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema's if/then keyword.
          then: {
            required: ["with"],
            properties: { with: { $ref: "#/definitions/moveInput" } },
          },
        },
        {
          if: { properties: { action: { const: "inbox" } } },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema's if/then keyword.
          then: {
            required: ["with"],
            properties: { with: { $ref: "#/definitions/inboxInput" } },
          },
        },
        {
          if: { properties: { action: { const: "createTask" } } },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema's if/then keyword.
          then: {
            required: ["with"],
            properties: { with: { $ref: "#/definitions/createTaskInput" } },
          },
        },
        {
          if: { properties: { action: { const: "message" } } },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema's if/then keyword.
          then: {
            required: ["with"],
            properties: { with: { $ref: "#/definitions/messageInput" } },
          },
        },
        {
          if: { properties: { action: { const: "suggestReviewers" } } },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema's if/then keyword.
          then: {
            properties: {
              with: { $ref: "#/definitions/suggestReviewersInput" },
            },
          },
        },
      ],
    },
    moveInput: {
      type: "object",
      additionalProperties: false,
      required: ["to"],
      properties: {
        to: {
          type: "string",
          minLength: 1,
          description:
            "A stage id of the task's type, or a phase id (backlog, in-progress, waiting, done) meaning the type's first stage in that phase.",
        },
        input: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Stage inputs (e.g. `permalink` for a Slack wait).",
        },
        environment: {
          type: "string",
          minLength: 1,
          description:
            "For a deploy stage: the deploy environment id to enter (default: the first).",
        },
        enter: {
          description:
            "Run the stage behavior's on-entry action (push/open PR, squash-merge). Default false.",
          anyOf: [{ type: "boolean" }, TEMPLATE],
        },
        outcome: {
          description: "How a move into done ends the task. Default completed.",
          anyOf: [{ enum: ["completed", "dropped"] }, TEMPLATE],
        },
      },
    },
    inboxInput: {
      type: "object",
      additionalProperties: false,
      required: ["title"],
      properties: {
        title: { type: "string", minLength: 1 },
        body: { type: "string" },
        priority: { anyOf: [{ type: "boolean" }, TEMPLATE] },
        dedupeKey: { type: "string", minLength: 1 },
        buttons: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["label", "action"],
            properties: {
              label: { type: "string", minLength: 1 },
              action: {
                enum: [...AUTOMATION_INBOX_BUTTON_ACTIONS],
              },
              with: { type: "object" },
            },
          },
        },
      },
    },
    createTaskInput: {
      type: "object",
      additionalProperties: false,
      required: ["title"],
      properties: {
        title: { type: "string", minLength: 1 },
        prompt: { type: "string" },
        type: {
          type: "string",
          minLength: 1,
          description: "The new task's type (e.g. `review`); default derived.",
        },
        repository: { type: "string" },
        pr: { anyOf: [{ type: "integer" }, { type: "string" }] },
        role: { anyOf: [{ enum: ["author", "reviewer"] }, TEMPLATE] },
        start: { anyOf: [{ type: "boolean" }, TEMPLATE] },
        stage: {
          type: "string",
          description:
            "Stage or phase id for the new task (`in-review`, `waiting`, …); default backlog or in-progress from `start`.",
        },
      },
    },
    messageInput: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: {
        text: { type: "string", minLength: 1 },
        mode: { anyOf: [{ enum: ["steer", "followUp"] }, TEMPLATE] },
        to: { type: "string" },
      },
    },
    suggestReviewersInput: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          description: "Candidates offered (default 3, at most 5).",
          anyOf: [{ type: "integer", minimum: 1, maximum: 5 }, TEMPLATE],
        },
      },
    },
  },
} as const;

/** The schema one file scope is validated against (shared definitions). */
export const GENERAL_FILE_SCHEMA = {
  definitions: AUTOMATIONS_SCHEMA.definitions,
  $ref: "#/definitions/generalFile",
} as const;

export const TYPE_FILE_SCHEMA = {
  definitions: AUTOMATIONS_SCHEMA.definitions,
  $ref: "#/definitions/typeFile",
} as const;
