function parseOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== value) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function getTrustedFrontendOrigins(environment: NodeJS.ProcessEnv = process.env): string[] {
  const baseUrl = environment.BETTER_AUTH_URL;
  if (!baseUrl) throw new Error("BETTER_AUTH_URL must be configured.");
  let baseOrigin: string;
  try {
    const parsedOrigin = parseOrigin(new URL(baseUrl).origin);
    if (!parsedOrigin) throw new Error("invalid_origin");
    baseOrigin = parsedOrigin;
  } catch {
    throw new Error("BETTER_AUTH_URL must be a valid absolute URL.");
  }

  const origins = new Set([baseOrigin]);
  const configured = environment.SOCKET_IO_ALLOWED_ORIGINS?.trim();
  if (configured) {
    for (const rawOrigin of configured.split(",")) {
      const origin = rawOrigin.trim();
      const parsed = parseOrigin(origin);
      if (!parsed) throw new Error("SOCKET_IO_ALLOWED_ORIGINS must contain only explicit HTTP(S) origins.");
      origins.add(parsed);
    }
  }
  if (environment.NODE_ENV !== "production") origins.add("http://127.0.0.1:5173");
  return [...origins];
}
