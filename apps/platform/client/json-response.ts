export class DashboardResponseError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function readDashboardJson<T>(response: Response): Promise<T> {
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    if (response.ok)
      throw new DashboardResponseError(
        response.status,
        `The dashboard returned an unexpected response (HTTP ${response.status}).`,
      );
  }
  if (!response.ok) {
    const detail = value && typeof value === "object" && "error" in value && value.error;
    const fallback = [502, 503, 504].includes(response.status)
      ? `The dashboard is temporarily unavailable (HTTP ${response.status}).`
      : `Dashboard request failed (HTTP ${response.status}).`;
    throw new DashboardResponseError(
      response.status,
      typeof detail === "string" && detail.trim() ? detail : fallback,
    );
  }
  return value as T;
}
