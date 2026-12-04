export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export function detectBasePath(): string {
  const metaBase = import.meta.env?.BASE_URL ?? "/obs/";
  return `/${metaBase.replace(/^\/+|\/+$/g, "")}`;
}

export interface ApiClient {
  setCsrfToken(token: string | null): void;
  get<T>(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  del<T>(path: string): Promise<T>;
}

/**
 * CSRF-aware, cookie-authenticated BFF API client.
 * Never persists credentials or CSRF tokens to localStorage/sessionStorage —
 * CSRF token lives strictly in JS memory for the active page session.
 */
export function createApiClient(basePath = detectBasePath(), fetchFn?: typeof fetch): ApiClient {
  let csrfToken: string | null = null;
  const apiBase = `${basePath.replace(/\/+$/, "")}/api`;

  async function request<T>(
    method: string,
    path: string,
    opts?: {
      readonly query?: Record<string, string | number | boolean | undefined>;
      readonly body?: unknown;
    },
  ): Promise<T> {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(
      `${apiBase}${cleanPath}`,
      globalThis.location?.origin || "http://localhost",
    );
    if (opts?.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const isMutating = method !== "GET" && method !== "HEAD";
    if (isMutating) {
      headers["Content-Type"] = "application/json";
      if (csrfToken) {
        headers["X-TPS-CSRF"] = csrfToken;
      }
    }

    const activeFetch = fetchFn ?? globalThis.fetch;
    const res = await activeFetch(url.pathname + url.search, {
      method,
      credentials: "same-origin",
      headers,
      body: isMutating && opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { error: text.slice(0, 200) };
      }
    }

    if (!res.ok) {
      const code = typeof parsed.code === "string" ? parsed.code : `http_${res.status}`;
      const message =
        typeof parsed.error === "string" ? parsed.error : `Request failed (${res.status})`;
      throw new ApiError(res.status, code, message);
    }

    return parsed as T;
  }

  return {
    setCsrfToken(token: string | null) {
      csrfToken = token;
    },
    get<T>(path: string, query?: Record<string, string | number | boolean | undefined>) {
      return request<T>("GET", path, { query });
    },
    post<T>(path: string, body?: unknown) {
      return request<T>("POST", path, { body: body ?? {} });
    },
    put<T>(path: string, body?: unknown) {
      return request<T>("PUT", path, { body: body ?? {} });
    },
    patch<T>(path: string, body?: unknown) {
      return request<T>("PATCH", path, { body: body ?? {} });
    },
    del<T>(path: string) {
      return request<T>("DELETE", path);
    },
  };
}
