export function trackNetworkPath() {
  let previous: { type: string; handle: string | null } | undefined;
  return (type: string | undefined, handle: string | null) => {
    if (!type || type === "NONE" || type === "UNKNOWN") return false;
    const changed =
      previous !== undefined &&
      (previous.type !== type ||
        (handle !== null && previous.handle !== null && handle !== previous.handle));
    previous = { type, handle: handle ?? (previous?.type === type ? previous.handle : null) };
    return changed;
  };
}
