const PATHS = {
  arrow: "M4 12h16M14 6l6 6-6 6",
  check: "M5 12.5l4.5 4.5L19 7",
  chevron: "M6 9l6 6 6-6",
  close: "M6 6l12 12M18 6L6 18",
  down: "M12 5v14M6 13l6 6 6-6",
  external: "M8 7h9v9M17 7L7 17",
  flag: "M6 21V4h12l-3 4.5L18 13H6",
  guide: "M12 11v6M12 7.5v.01M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0",
  pause: "M8 5v14M16 5v14",
  play: "M8 5l11 7-11 7z",
  restart: "M5 4v5h5M5.6 9A8 8 0 1 1 4 13.5",
  review: "M12 6.5C10 5 7 4.5 4 5v13c3-.5 6 0 8 1.5 2-1.5 5-2 8-1.5V5c-3-.5-6 0-8 1.5zM12 6.5v13",
  shuffle: "M4 7h3.5c5 0 5 10 10 10H20M4 17h3.5c1.9 0 3-1.4 4-3.2M13 9.5C14 8 15.3 7 17.5 7H20M17 4l3 3-3 3M17 14l3 3-3 3",
  up: "M12 19V5M6 11l6-6 6 6",
};

/** Decorative: the control around it carries the name. */
export function Icon({ name, filled = false }: { name: keyof typeof PATHS; filled?: boolean }) {
  return <svg className={filled ? "icon filled" : "icon"} viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}
