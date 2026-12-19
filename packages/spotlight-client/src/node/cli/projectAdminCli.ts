export interface ProjectAdminCliOptions {
  subcommand: "list" | "validate" | "preview" | "publish" | "rollback";
  adminUrl: string;
  environmentId?: string;
  projectId?: string;
  token?: string;
  baseRevision?: number;
  targetRevision?: number;
  reason?: string;
  payloadJson?: unknown;
}

export async function runProjectAdminCommand(
  options: ProjectAdminCliOptions,
): Promise<{ status: number; data: unknown }> {
  const base = options.adminUrl.replace(/\/$/u, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.environmentId
      ? { "X-Spotlight-Environment": options.environmentId }
      : {}),
  };

  let url = `${base}/admin/v1/projects`;
  let method: "GET" | "POST" = "GET";
  let body: unknown = undefined;

  if (options.subcommand === "list") {
    method = "GET";
  } else {
    if (!options.projectId) {
      throw new Error(
        `spotlight project ${options.subcommand} requires --project <projectId>.`,
      );
    }
    const pid = encodeURIComponent(options.projectId);
    method = "POST";
    if (options.subcommand === "validate") {
      url = `${base}/admin/v1/projects/${pid}/validate`;
      body = options.payloadJson ?? {};
    } else if (options.subcommand === "preview") {
      url = `${base}/admin/v1/projects/${pid}/preview`;
      body = options.payloadJson ?? {};
    } else if (options.subcommand === "publish") {
      url = `${base}/admin/v1/projects/${pid}/publish`;
      body = {
        baseRevision: options.baseRevision,
        reason: options.reason ?? "CLI publish",
      };
    } else if (options.subcommand === "rollback") {
      url = `${base}/admin/v1/projects/${pid}/rollback`;
      body = {
        baseRevision: options.baseRevision,
        targetRevision: options.targetRevision,
        reason: options.reason ?? "CLI rollback",
      };
    }
  }

  const res = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain text error
  }
  return { status: res.status, data };
}
