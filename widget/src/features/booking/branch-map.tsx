"use client";

import { useEffect, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import { mapFrameUrl, type MapPoint } from "./map-urls";

type MappedBranch = { id: string; name: string; mapPoint?: MapPoint | null };

const TILE_SIZE = 256;
const project = ({ lon, lat }: MapPoint, zoom: number) => {
  const scale = TILE_SIZE * 2 ** zoom;
  const latitude = Math.max(-85, Math.min(85, lat)) * Math.PI / 180;
  return {
    x: (lon + 180) / 360 * scale,
    y: (1 - Math.log(Math.tan(latitude) + 1 / Math.cos(latitude)) / Math.PI) / 2 * scale,
  };
};

const unproject = ({ x, y }: { x: number; y: number }, zoom: number): MapPoint => {
  const scale = TILE_SIZE * 2 ** zoom;
  return {
    lon: (x / scale * 360 - 180),
    lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y / scale))) * 180 / Math.PI,
  };
};

export function BranchMap({ branches, selectedId, onSelect, preview = false }: {
  branches: MappedBranch[];
  selectedId?: string;
  onSelect?: (id: string) => void;
  preview?: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const located = branches.filter((branch) => branch.mapPoint);
  let zoom = preview ? 15 : 10;
  if (!preview && located.length > 1 && size.width && size.height) {
    for (let candidate = 13; candidate >= 7; candidate--) {
      const points = located.map((branch) => project(branch.mapPoint!, candidate));
      if (Math.max(...points.map((point) => point.x)) - Math.min(...points.map((point) => point.x)) <= size.width - 76 &&
          Math.max(...points.map((point) => point.y)) - Math.min(...points.map((point) => point.y)) <= size.height - 92) {
        zoom = candidate;
        break;
      }
    }
  }
  const points = located.map((branch) => ({ branch, ...project(branch.mapPoint!, zoom) }));
  const center = points.length ? {
    x: (Math.min(...points.map((point) => point.x)) + Math.max(...points.map((point) => point.x))) / 2,
    y: (Math.min(...points.map((point) => point.y)) + Math.max(...points.map((point) => point.y))) / 2,
  } : null;
  const mapSource = center && size.width && size.height
    ? mapFrameUrl(unproject(center, zoom), zoom) : null;
  return (
    <div className={preview ? "branch-map branch-map-preview" : "branch-map"} ref={container}>
      {mapSource ? (
        <iframe
          className="branch-map-frame"
          src={mapSource}
          title={preview ? `Карта филиала ${branches[0]?.name ?? ""}` : "Карта филиалов Волгограда"}
          loading={preview ? "lazy" : "eager"}
          referrerPolicy="strict-origin-when-cross-origin"
          tabIndex={-1}
          aria-hidden="true"
        />
      ) : null}
      {center && points.map(({ branch, x, y }) => {
        const style = { left: size.width / 2 + x - center.x, top: size.height / 2 + y - center.y };
        return preview ? (
          <span key={branch.id} className="branch-map-pin branch-map-preview-pin" style={style} aria-hidden="true">
            <MapPin size={30} fill="currentColor" />
          </span>
        ) : (
          <button
            key={branch.id}
            type="button"
            className="branch-map-pin"
            style={style}
            aria-label={`Выбрать филиал: ${branch.name}`}
            aria-pressed={selectedId === branch.id}
            onClick={() => onSelect?.(branch.id)}
          >
            <MapPin size={27} fill="currentColor" />
          </button>
        );
      })}
    </div>
  );
}
