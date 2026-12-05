// E2E-only fake `fetch` for Jira REST (`HARBORMASTER_E2E_JIRA_FIXTURE`).

import { readFileSync } from "node:fs";

interface FixtureResponse {
  method?: string;
  pathIncludes: string;
  status?: number;
  body: unknown;
}

interface FixtureFile {
  responses: FixtureResponse[];
}

export function jiraE2eFetch(fixturePath: string): typeof fetch {
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as FixtureFile;
  return (async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const match = fixture.responses.find(
      (entry) =>
        url.includes(entry.pathIncludes) &&
        (!entry.method || entry.method === method),
    );
    if (!match) {
      return new Response(`no Jira fixture for ${method} ${url}`, {
        status: 500,
      });
    }
    return new Response(JSON.stringify(match.body), {
      status: match.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}
