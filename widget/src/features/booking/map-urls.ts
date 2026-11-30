export type MapPoint = { lon: number; lat: number };

export function mapFrameUrl(center: MapPoint, zoom: number) {
  const url = new URL("https://yandex.ru/map-widget/v1/");
  url.searchParams.set("ll", `${center.lon},${center.lat}`);
  url.searchParams.set("z", String(zoom));
  return url.toString();
}

export function overviewMapUrl(points: MapPoint[], selected?: MapPoint) {
  const url = new URL("https://yandex.ru/map-widget/v1/");
  const center = selected ?? {
    lon: Number((points.reduce((total, point) => total + point.lon, 0) / points.length).toFixed(6)),
    lat: Number((points.reduce((total, point) => total + point.lat, 0) / points.length).toFixed(6)),
  };
  url.searchParams.set("ll", `${center.lon},${center.lat}`);
  url.searchParams.set("z", selected || points.length === 1 ? "15" : "11");
  url.searchParams.set("pt", points.map((point) =>
    `${point.lon},${point.lat},pm2rdm`).join("~"));
  return url.toString();
}
