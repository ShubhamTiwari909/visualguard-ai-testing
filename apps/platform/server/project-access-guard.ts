import { PlatformError } from "./errors.js";
import type { PlatformRepository, StateStore } from "./storage-contracts.js";

export interface ProjectGuard {
  status: "active" | "deleting";
  operation?: string;
}

export async function prepareProjectAccess(state: StateStore, repository: PlatformRepository, id: string) {
  // Initialize before reading evidence so concurrent deletion observes the same guard.
  await state.create<ProjectGuard>("invitation-projects", id, { status: "active" });
  if (!(await repository.projects([id])).length || (await repository.isDeletedProject(id)))
    throw new PlatformError(410, "Project is unavailable");
}

/** A membership grant and project deletion both write this guard. */
export async function touchProject(store: StateStore, id: string) {
  const guard = await store.get<ProjectGuard>("invitation-projects", id);
  if (!guard || guard.value.status !== "active")
    throw new PlatformError(410, "Project is unavailable");
  if (!(await store.replace("invitation-projects", guard)))
    throw new PlatformError(409, "Project access changed; refresh and retry");
}
