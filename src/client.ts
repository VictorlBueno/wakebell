import { type ErrorCode, WakeBellError } from "./errors.ts";
import { DEFAULT_URL, readToken } from "./home.ts";
import type {
  Agenda,
  AgendaInput,
  Bell,
  BellChanges,
  BellFilter,
  BellInput,
  Ring,
  RingStatus,
} from "./types.ts";

export { WakeBellError } from "./errors.ts";
export { verify } from "./signature.ts";
export type * from "./types.ts";

export interface ClientOptions {
  /** `WAKEBELL_URL`, or `http://127.0.0.1:2355`. */
  url?: string;
  /** `WAKEBELL_TOKEN`, or the key in `~/.wakebell/token`. */
  token?: string;
}

/** Talks to a running Wake Bell. The methods are those of `WakeBell`, over HTTP. */
export class WakeBellClient {
  readonly #url: string;
  readonly #token: string | undefined;

  constructor(options: ClientOptions = {}) {
    this.#url = (options.url ?? (process.env.WAKEBELL_URL || DEFAULT_URL)).replace(/\/+$/, "");
    this.#token = options.token ?? readToken();
  }

  add(input: BellInput): Promise<Bell> {
    return this.#send("POST", "/v1/bells", input);
  }

  set(id: string, input: BellInput): Promise<Bell> {
    return this.#send("PUT", `/v1/bells/${encodeURIComponent(id)}`, input);
  }

  change(id: string, changes: BellChanges): Promise<Bell> {
    return this.#send("PATCH", `/v1/bells/${encodeURIComponent(id)}`, changes);
  }

  get(id: string): Promise<Bell> {
    return this.#send("GET", `/v1/bells/${encodeURIComponent(id)}`);
  }

  async list(filter: BellFilter = {}): Promise<Bell[]> {
    return (await this.#send<{ bells: Bell[] }>("GET", `/v1/bells${query({ ...filter })}`)).bells;
  }

  remove(id: string): Promise<void> {
    return this.#send("DELETE", `/v1/bells/${encodeURIComponent(id)}`);
  }

  pause(id: string): Promise<Bell> {
    return this.#send("POST", `/v1/bells/${encodeURIComponent(id)}/pause`);
  }

  resume(id: string): Promise<Bell> {
    return this.#send("POST", `/v1/bells/${encodeURIComponent(id)}/resume`);
  }

  skip(id: string, until?: string): Promise<Bell> {
    return this.#send("POST", `/v1/bells/${encodeURIComponent(id)}/skip`, { until });
  }

  move(id: string, to: string): Promise<Bell> {
    return this.#send("POST", `/v1/bells/${encodeURIComponent(id)}/move`, { to });
  }

  agenda(input: AgendaInput = {}): Promise<Agenda> {
    return this.#send("GET", `/v1/agenda${query({ ...input })}`);
  }

  ring(id: string): Promise<Ring> {
    return this.#send("POST", `/v1/bells/${encodeURIComponent(id)}/ring`);
  }

  async rings(filter: { bell?: string; status?: RingStatus; limit?: number } = {}): Promise<Ring[]> {
    return (await this.#send<{ rings: Ring[] }>("GET", `/v1/rings${query(filter)}`)).rings;
  }

  getRing(id: string): Promise<Ring> {
    return this.#send("GET", `/v1/rings/${encodeURIComponent(id)}`);
  }

  done(ring: string): Promise<Ring> {
    return this.#send("POST", `/v1/rings/${encodeURIComponent(ring)}/done`);
  }

  snooze(ring: string, wait: string): Promise<Ring> {
    return this.#send("POST", `/v1/rings/${encodeURIComponent(ring)}/snooze`, { for: wait });
  }

  async #send<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(this.#url + path, {
        method,
        headers: {
          ...(this.#token && { authorization: `Bearer ${this.#token}` }),
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new WakeBellError(
        "unreachable",
        `Wake Bell is not answering at ${this.#url}; is "wakebell start" running?`,
      );
    }
    if (response.status === 204) return undefined as T;
    const answer = (await response.json().catch(() => null)) as
      | (T & { error?: { code: ErrorCode; message: string; field?: string } })
      | null;
    if (response.ok && answer) return answer;
    const error = answer?.error;
    throw new WakeBellError(
      error?.code ?? "unreachable",
      error?.message ?? `${this.#url} answered ${response.status}: that is not Wake Bell`,
      error?.field,
    );
  }
}

function query(filter: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value !== undefined) params.set(key, String(value));
  return params.size === 0 ? "" : `?${params}`;
}
