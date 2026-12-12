// Container sizing per project (pure, unit-tested). Instance types: https://developers.cloudflare.com/containers/platform-details/limits/
export type InstanceType = "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4"

export const DEFAULT_INSTANCE: InstanceType = "lite" // 1/16 vCPU, 256 MiB
// The self-editing project builds and deploys opencode-workerd (npm ci, tsc ~800 MB, wrangler ~700 MB): basic (1 GiB) OOMed,
// so it gets standard-1 (1/2 vCPU, 4 GiB). Applies on the next container start.
export const BUILD_PROJECT_INSTANCE: InstanceType = "standard-1"
export const BUILD_PROJECTS: ReadonlySet<string> = new Set(["opencode-workerd"])

export function instanceFor(project: string): InstanceType {
  return BUILD_PROJECTS.has(project) ? BUILD_PROJECT_INSTANCE : DEFAULT_INSTANCE
}
