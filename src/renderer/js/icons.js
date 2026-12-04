/* ==========================================================================
   EduLedger — Icon library
   24×24 stroke icons, 1.7px stroke, round joins. Hand-authored to stay
   cohesive; no external icon font or dependency.
   Usage: import { Icons } from '../icons.js'; Icons.dashboard → svg html
   ========================================================================== */

const attr = {
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.7',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
};

const wrap = (inner, viewBox = '0 0 24 24') =>
  `<svg viewBox="${viewBox}" ${Object.entries(attr)
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ')}>${inner}</svg>`;

export const Icons = {
  /* ---- Navigation ---- */
  dashboard: wrap(
    '<rect x="4" y="4" width="7" height="9" rx="1.5"/><rect x="13" y="4" width="7" height="5" rx="1.5"/><rect x="13" y="11" width="7" height="9" rx="1.5"/><rect x="4" y="15" width="7" height="5" rx="1.5"/>'
  ),
  donors: wrap(
    '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3 2.8-4.6 5.5-4.6s4.9 1.6 5.5 4.6"/><path d="M15.5 5.4a3.2 3.2 0 1 1 0 5.2"/><path d="M17.4 14.6c2 .5 3.4 1.9 3.9 4.4"/>'
  ),
  donations: wrap(
    '<path d="M12 20.5C7 16.7 3.5 13.5 3.5 9.8 3.5 7 5.7 5 8.2 5c1.5 0 2.9.7 3.8 1.9C12.9 5.7 14.3 5 15.8 5c2.5 0 4.7 2 4.7 4.8 0 3.7-3.5 6.9-8.5 10.7Z"/><path d="M12 9.5v5M9.5 12h5"/>'
  ),
  inventory: wrap(
    '<path d="M12 3 20 7v10l-8 4-8-4V7l8-4Z"/><path d="M4.2 7.2 12 11l7.8-3.8"/><path d="M12 11v9.5"/><path d="M8 5.1l7.8 3.8"/>'
  ),
  beneficiaries: wrap(
    '<circle cx="12" cy="7" r="3"/><path d="M5.5 20c.7-3.5 3.3-5.5 6.5-5.5s5.8 2 6.5 5.5"/><circle cx="4.5" cy="9.5" r="1.9"/><circle cx="19.5" cy="9.5" r="1.9"/>'
  ),
  distributions: wrap(
    '<path d="M3.5 7.5h11v9h-11z"/><path d="M14.5 10h3.3l2.7 3v3.5h-6"/><circle cx="7.5" cy="18.5" r="1.8"/><circle cx="16.5" cy="18.5" r="1.8"/>'
  ),
  blockchain: wrap(
    '<rect x="3.5" y="3.5" width="7.2" height="6" rx="1.4"/><rect x="13.3" y="14.5" width="7.2" height="6" rx="1.4"/><path d="M10.7 6.5h4.1a1.8 1.8 0 0 1 1.8 1.8v6.2"/><path d="m18.6 12.7 2.1 1.8-2.1 1.8"/><path d="M13.3 17.5H9.2a1.8 1.8 0 0 1-1.8-1.8V9.5"/><path d="m5.4 11.3-2.1-1.8 2.1-1.8"/>'
  ),
  reports: wrap(
    '<path d="M4.5 4.5h15a0 0 0 0 1 0 0v13a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-13a0 0 0 0 1 0 0Z"/><path d="M8.5 15.5v-4M12 15.5V8.5M15.5 15.5v-2.5"/>'
  ),
  settings: wrap(
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 12a7.4 7.4 0 0 0-.1-1.1l2-1.5-1.9-3.3-2.3 1a7.4 7.4 0 0 0-1.9-1.1L14.8 3.5h-3.8L10.6 6a7.4 7.4 0 0 0-1.9 1.1l-2.3-1-1.9 3.3 2 1.5a7.4 7.4 0 0 0 0 2.2l-2 1.5 1.9 3.3 2.3-1a7.4 7.4 0 0 0 1.9 1.1l.4 2.5h3.8l.4-2.5a7.4 7.4 0 0 0 1.9-1.1l2.3 1 1.9-3.3-2-1.5c.06-.36.1-.73.1-1.1Z"/>'
  ),

  /* ---- UI ---- */
  menu: wrap(
    '<path d="M4 7h16M4 12h16M4 17h16"/>'
  ),
  search: wrap(
    '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-3.4-3.4"/>'
  ),
  bell: wrap(
    '<path d="M18 9.5c0-3.3-2.7-6-6-6s-6 2.7-6 6c0 6-2 6.5-2 6.5h16s-2-.5-2-6.5"/><path d="M10 19.5a2.2 2.2 0 0 0 4 0"/>'
  ),
  chevronDown: wrap('<path d="m7 10 5 5 5-5"/>'),
  chevronRight: wrap('<path d="m10 7 5 5-5 5"/>'),
  arrowRight: wrap('<path d="M4 12h15M13 6l6 6-6 6"/>'),
  arrowUpRight: wrap('<path d="M7 17 17 7M9 7h8v8"/>'),
  plus: wrap('<path d="M12 5v14M5 12h14"/>'),
  check: wrap('<path d="m5 12.5 4.5 4.5L19 7"/>'),
  x: wrap('<path d="m6 6 12 12M18 6 6 18"/>'),
  download: wrap(
    '<path d="M12 4v11M7.5 11 12 15.5 16.5 11"/><path d="M5 19.5h14"/>'
  ),
  upload: wrap(
    '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5 19.5h14"/>'
  ),
  refresh: wrap(
    '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>'
  ),
  filter: wrap('<path d="M4 6h16M7 12h10M10 18h4"/>'),
  edit: wrap(
    '<path d="M14.5 5.5 18.5 9.5 8.5 19.5H4.5v-4l10-10Z"/><path d="m13 7 4 4"/>'
  ),
  trash: wrap(
    '<path d="M5 7h14"/><path d="M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2"/><path d="M7 7l.8 12a1 1 0 0 0 1 .9h6.4a1 1 0 0 0 1-.9L17 7"/><path d="M10 11v5M14 11v5"/>'
  ),
  eye: wrap(
    '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/>'
  ),
  alert: wrap(
    '<path d="M12 4 2.8 19.5h18.4L12 4Z"/><path d="M12 10v4.5"/><circle cx="12" cy="17" r="0.5"/>'
  ),
  info: wrap(
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><circle cx="12" cy="8" r="0.5"/>'
  ),
  help: wrap(
    '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.3A2.6 2.6 0 0 1 12 7.5c1.4 0 2.5 1 2.5 2.3 0 1.6-2.5 2-2.5 3.7"/><circle cx="12" cy="16.5" r="0.5"/>'
  ),
  shield: wrap(
    '<path d="M12 3.5 5 6.2v5.6c0 4.2 2.9 7.1 7 8.7 4.1-1.6 7-4.5 7-8.7V6.2L12 3.5Z"/><path d="m9 12 2.2 2.2L15.5 10"/>'
  ),
  calendar: wrap(
    '<rect x="4" y="5.5" width="16" height="14.5" rx="1.8"/><path d="M4 10h16"/><path d="M8.5 3.5v4M15.5 3.5v4"/>'
  ),
  clock: wrap(
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'
  ),
  box: wrap(
    '<path d="M12 3 20 7v10l-8 4-8-4V7l8-4Z"/><path d="M4.2 7.2 12 11l7.8-3.8"/><path d="M12 11v9.5"/>'
  ),
  peso: wrap(
    '<path d="M7 20V5.5h5.5a4.25 4.25 0 0 1 0 8.5H7"/><path d="M6 8.5h12M6 11.5h12"/>'
  ),
  trendUp: wrap('<path d="m3.5 16.5 6-6 4 4 7-7.5"/><path d="M15 6.5h5.5V12"/>'),
  link: wrap(
    '<path d="M10.5 13.5a4 4 0 0 0 5.7 0l3-3a4 4 0 1 0-5.7-5.6l-1.2 1.2"/><path d="M13.5 10.5a4 4 0 0 0-5.7 0l-3 3a4 4 0 1 0 5.7 5.6l1.2-1.2"/>'
  ),
  doc: wrap(
    '<path d="M6.5 3.5h7L19 9v11.5h-12.5z"/><path d="M13.5 3.5V9H19"/><path d="M9.5 13h5M9.5 16.5h5"/>'
  ),
  school: wrap(
    '<path d="m12 4 9 4.5-9 4.5L3 8.5 12 4Z"/><path d="M6.5 10.6V15c0 1.7 2.5 3 5.5 3s5.5-1.3 5.5-3v-4.4"/><path d="M21 8.5v5"/>'
  ),
  users: wrap(
    '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/><circle cx="17" cy="9.5" r="2.4"/><path d="M17.8 14.6c1.7.6 2.9 2 3.2 4.4"/>'
  ),
  mail: wrap(
    '<rect x="3.5" y="5.5" width="17" height="13" rx="1.8"/><path d="m4.5 7.5 7.5 5.5 7.5-5.5"/>'
  ),
  phone: wrap(
    '<path d="M7.6 3.5H5.8A1.8 1.8 0 0 0 4 5.4c.3 4 2.1 7.7 5.1 10.6s6.6 4.8 10.6 5.1a1.8 1.8 0 0 0 1.9-1.8v-1.8a1.8 1.8 0 0 0-1.5-1.8l-2.5-.4a1.8 1.8 0 0 0-1.8.8l-.7 1.2a12.7 12.7 0 0 1-5-5l1.2-.7a1.8 1.8 0 0 0 .8-1.8l-.4-2.5a1.8 1.8 0 0 0-1.9-1.5Z"/>'
  ),
  mapPin: wrap(
    '<path d="M12 21s-6.5-5.3-6.5-10.2A6.5 6.5 0 0 1 12 4.3a6.5 6.5 0 0 1 6.5 6.5C18.5 15.7 12 21 12 21Z"/><circle cx="12" cy="10.7" r="2.3"/>'
  ),
  tag: wrap(
    '<path d="m4 11.5 8-8L20 3.5l.5 8-8 8a1.5 1.5 0 0 1-2.1 0l-6.4-6.9a1.5 1.5 0 0 1 0-2.1Z" transform="rotate(90 12 12)"/><circle cx="12" cy="8" r="1.2"/>'
  ),
  sun: wrap(
    '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/>'
  ),
  moon: wrap('<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/>'),
  monitor: wrap(
    '<rect x="3.5" y="4.5" width="17" height="12" rx="1.8"/><path d="M9 20h6M12 16.5V20"/>'
  ),
  database: wrap(
    '<ellipse cx="12" cy="5.5" rx="8" ry="2.8"/><path d="M4 5.5v6c0 1.5 3.6 2.8 8 2.8s8-1.3 8-2.8v-6"/><path d="M4 11.5v6c0 1.5 3.6 2.8 8 2.8s8-1.3 8-2.8v-6"/>'
  ),
  fileText: wrap(
    '<path d="M6.5 3.5h7L19 9v11.5h-12.5z"/><path d="M13.5 3.5V9H19"/><path d="M9.5 13h5M9.5 16.5h5"/>'
  ),
  printer: wrap(
    '<path d="M7 8V3.5h10V8"/><rect x="4" y="8" width="16" height="8" rx="1.5"/><path d="M7 13h10v7.5H7z"/>'
  ),
  external: wrap(
    '<path d="M14 4.5h5.5V10"/><path d="M19.5 4.5 11 13"/><path d="M19.5 13.5v4a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2h4"/>'
  ),
  hash: wrap(
    '<path d="M5 9h14M5 15h14M9.5 4 8 20M16 4l-1.5 16"/>'
  ),
  shieldCheck: wrap(
    '<path d="M12 3.5 5 6.2v5.6c0 4.2 2.9 7.1 7 8.7 4.1-1.6 7-4.5 7-8.7V6.2L12 3.5Z"/><path d="m9 12 2.2 2.2L15.5 10"/>'
  ),
  warehouse: wrap(
    '<path d="M3.5 20V9.5L12 4l8.5 5.5V20"/><path d="M3.5 20h17"/><path d="M7.5 20v-7h9v7"/><path d="M7.5 16.5h9"/>'
  ),
  truck: wrap(
    '<path d="M3.5 6.5h10v9h-10z"/><path d="M13.5 10h3.8l2.7 3.2v2.3h-2.4"/><circle cx="7.5" cy="17.5" r="1.8"/><circle cx="16.3" cy="17.5" r="1.8"/><path d="M9.3 17.5h5"/>'
  ),
  book: wrap(
    '<path d="M4.5 5A2.5 2.5 0 0 1 7 2.5h13V18H7A2.5 2.5 0 0 0 4.5 20.5V5Z"/><path d="M4.5 20.5A2.5 2.5 0 0 1 7 18h13v3.5H7"/>'
  ),
  pie: wrap(
    '<path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5H12V3.5Z"/><path d="M15.5 3.8A8.5 8.5 0 0 1 20.2 8.5H15.5V3.8Z"/>'
  ),
  clipboard: wrap(
    '<rect x="5.5" y="4.5" width="13" height="16" rx="1.8"/><path d="M9 4.5V3.5h6v1"/><path d="M9 10h6M9 14h6"/>'
  ),
  building: wrap(
    '<path d="M5.5 20.5v-15l7-3v18"/><path d="M12.5 8h6v12.5"/><path d="M8.5 8.5h.01M8.5 12h.01M8.5 15.5h.01M15.5 11.5h.01M15.5 15.5h.01"/><path d="M3.5 20.5h17"/>'
  ),
  dots: wrap(
    '<circle cx="5.5" cy="12" r="0.8"/><circle cx="12" cy="12" r="0.8"/><circle cx="18.5" cy="12" r="0.8"/>'
  ),
  sortAsc: wrap('<path d="M8 6v12M5 15l3 3 3-3"/>'),
  checkCircle: wrap(
    '<circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/>'
  ),
  xCircle: wrap(
    '<circle cx="12" cy="12" r="8.5"/><path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6"/>'
  ),
  clockAlert: wrap(
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'
  ),
};

/* Convenience: icon with custom size class */
export function icon(name, cls = '') {
  return cls ? Icons[name].replace('<svg ', `<svg class="${cls}" `) : Icons[name];
}
