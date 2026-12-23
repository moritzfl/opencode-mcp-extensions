type DesktopTarget = { url: string; sha256: string; size?: number }
type DesktopRelease = {
  version?: string
  targets?: Record<string, DesktopTarget>
  metadata?: { targets?: Record<string, DesktopTarget>; history?: DesktopRelease[] }
  history?: DesktopRelease[]
}

export function desktopTarget(feed: DesktopRelease, version: string, name: string): DesktopTarget | undefined {
  const history = [...(feed.metadata?.history ?? []), ...(feed.history ?? [])]
  const release = [feed, ...history].find((candidate) => candidate.version === version)
  const target = release?.metadata?.targets?.[name] ?? release?.targets?.[name]
  if (typeof target?.url !== "string" || !target.url || !/^[a-f0-9]{64}$/.test(target.sha256 ?? "")) return undefined
  return target
}
