export interface MonitorLayout {
  id: string;
  name: string;
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  position: string;
}

export interface CaptureMetadata {
  capturedAt: string;
  monitors: MonitorLayout[];
}

export function sortMonitorsByPhysical<T extends { x: number; y: number }>(monitors: T[]): T[] {
  return [...monitors].sort((a, b) => a.x - b.x || a.y - b.y);
}

export function physicalPositionTag(
  monitor: { x: number; y: number },
  all: Array<{ x: number; y: number }>,
): string {
  if (all.length <= 1) return "Center";
  const xs = all.map((item) => item.x);
  const ys = all.map((item) => item.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const tags: string[] = [];
  if (maxY - minY > 200) {
    if (monitor.y <= minY && monitor.y < maxY) tags.push("Top");
    else if (monitor.y >= maxY && monitor.y > minY) tags.push("Bottom");
  }
  if (maxX - minX > 200) {
    if (monitor.x <= minX && monitor.x < maxX) tags.push("Left");
    else if (monitor.x >= maxX && monitor.x > minX) tags.push("Right");
    else tags.push("Center");
  } else if (tags.length === 0) {
    tags.push("Center");
  }
  return tags.join(" · ") || "Center";
}

export function displayIdFromName(name: string, fallbackIndex: number): string {
  const match = name.match(/DISPLAY\s*(\d+)/i);
  if (match) return `DISPLAY${match[1]}`;
  return name.replace(/^\\\\\.\\/, "") || `DISPLAY${fallbackIndex}`;
}

export function decorateMonitorLayouts(
  monitors: Array<Omit<MonitorLayout, "position" | "id"> & { id?: string }>,
): MonitorLayout[] {
  const sorted = sortMonitorsByPhysical(monitors);
  return sorted.map((monitor, index) => ({
    id: monitor.id ?? `monitor-${index + 1}`,
    name: displayIdFromName(monitor.name, index + 1),
    file: monitor.file,
    x: monitor.x,
    y: monitor.y,
    width: monitor.width,
    height: monitor.height,
    primary: monitor.primary,
    position: physicalPositionTag(monitor, sorted),
  }));
}

export function stripUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf.toString("ascii", 1, 4) !== "PNG") return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

export function parseCaptureMetadata(raw: string): CaptureMetadata | null {
  try {
    const parsed = JSON.parse(stripUtf8Bom(raw)) as Partial<CaptureMetadata> & { monitors?: unknown };
    const list = Array.isArray(parsed.monitors) ? parsed.monitors : Array.isArray(parsed) ? parsed : null;
    if (!list) return null;
    const monitors = decorateMonitorLayouts(
      list
        .map((item, index) => {
          const row = item as Record<string, unknown>;
          const x = Number(row.x);
          const y = Number(row.y);
          const width = Number(row.width);
          const height = Number(row.height);
          if (![x, y, width, height].every((value) => Number.isFinite(value))) return null;
          return {
            id: typeof row.id === "string" ? row.id : `monitor-${index + 1}`,
            name: typeof row.name === "string" ? row.name : `DISPLAY${index + 1}`,
            file: typeof row.file === "string" ? row.file : `mon-${index + 1}.png`,
            x,
            y,
            width,
            height,
            primary: row.primary === true || row.primary === 1 || row.primary === "1",
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null),
    );
    if (monitors.length === 0) return null;
    return {
      capturedAt: typeof parsed.capturedAt === "string" ? parsed.capturedAt : new Date().toISOString(),
      monitors,
    };
  } catch {
    return null;
  }
}

export function inferMetadataFromFiles(files: string[]): CaptureMetadata {
  const images = files.filter((name) => /^mon-\d+\.(png|jpg|jpeg)$/i.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return {
    capturedAt: new Date().toISOString(),
    monitors: decorateMonitorLayouts(
      images.map((file, index) => ({
        name: `DISPLAY${index + 1}`,
        file,
        x: index * 1920,
        y: 0,
        width: 0,
        height: 0,
        primary: index === 0,
      })),
    ),
  };
}

export function applyPngDimensions(
  metadata: CaptureMetadata,
  sizes: Record<string, { width: number; height: number } | null | undefined>,
): CaptureMetadata {
  return {
    ...metadata,
    monitors: decorateMonitorLayouts(
      metadata.monitors.map((monitor) => {
        const size = sizes[monitor.file];
        if (!size || (monitor.width > 0 && monitor.height > 0)) return monitor;
        return { ...monitor, width: size.width, height: size.height };
      }),
    ),
  };
}
