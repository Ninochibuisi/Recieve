/** Line pictures on a 20 by 20 grid. */
const sv = { width: 20, height: 20, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
export const Icon = {
  bell: <svg {...sv}><path d="M5 13.5V9a5 5 0 0 1 10 0v4.5l1.5 1.5h-13Z" /><path d="M8.5 17.2a1.7 1.7 0 0 0 3 0" /></svg>,
  eye: <svg {...sv}><path d="M2 10s2.8-5 8-5 8 5 8 5-2.8 5-8 5-8-5-8-5Z" /><circle cx="10" cy="10" r="2.3" /></svg>,
  eyeOff: <svg {...sv}><path d="M3 3l14 14M8 5.3A8 8 0 0 1 10 5c5.2 0 8 5 8 5a14 14 0 0 1-2.5 3M5.5 6.600A14 14 0 0 0 2 10s2.8 5 8 5a8 8 0 0 0 3-.6" /></svg>,
  till: <svg {...sv}><rect x="3" y="2.5" width="14" height="15" rx="3" /><path d="M6.5 6.500h7M6.8 10.500h.01M10 10.500h.01M13.2 10.500h.01M6.8 14h.01M10 14h.01M13.2 14h.01" strokeWidth="1.9" /></svg>,
  link: <svg {...sv}><path d="M8.5 11.500a3 3 0 0 0 4.3 0l2.7-2.700a3 3 0 0 0-4.3-4.300L10.3 5.400M11.5 8.500a3 3 0 0 0-4.3 0l-2.7 2.700a3 3 0 0 0 4.3 4.300l.9-.9" /></svg>,
  back: <svg {...sv}><path d="M7 4.500h9a1.5 1.5 0 0 1 1.5 1.500v8a1.5 1.5 0 0 1-1.5 1.500H7L2 10Z" /><path d="m9.5 8 4 4M13.5 8l-4 4" /></svg>,
  tick: <svg {...sv}><path d="m4.5 10.5 3.8 3.8 7.2-8" /></svg>,
  close: <svg {...sv}><path d="m5.5 5.5 9 9M14.5 5.500l-9 9" /></svg>,
  more: <svg {...sv}><path d="M4 10h.01M10 10h.01M16 10h.01" strokeWidth="2.6" strokeLinecap="round" /></svg>,
  home: <svg {...sv}><path d="M3.5 9 10 3.5 16.5 9v7a1 1 0 0 1-1 1h-3v-4.5h-5V17h-3a1 1 0 0 1-1-1Z" /></svg>,
  projects: <svg {...sv}><rect x="2.5" y="3.5" width="6.5" height="6.5" rx="2" /><rect x="11" y="3.5" width="6.5" height="6.5" rx="2" /><rect x="2.5" y="12" width="6.5" height="5" rx="2" /><rect x="11" y="12" width="6.5" height="5" rx="2" /></svg>,
  business: <svg {...sv}><rect x="2.5" y="6" width="15" height="10.5" rx="2" /><path d="M7 6V4.5A1.5 1.5 0 0 1 8.5 3h3A1.5 1.5 0 0 1 13 4.5V6M2.5 10.5h15" /></svg>,
  customers: <svg {...sv}><circle cx="10" cy="7" r="3" /><path d="M4 17c.7-3 3-4.5 6-4.5s5.3 1.5 6 4.5" /></svg>,
  payouts: <svg {...sv}><rect x="2.5" y="5" width="15" height="11" rx="2" /><path d="M2.5 9h15M6 13h3" /></svg>,
  team: <svg {...sv}><circle cx="7.5" cy="7" r="2.8" /><path d="M2.5 16.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" /><circle cx="14" cy="7.5" r="2.2" /><path d="M14.5 12.2c1.6.3 2.7 1.5 3 3.3" /></svg>,
  shield: <svg {...sv}><path d="M10 2.5 16 5v4.5c0 4-2.6 6.8-6 8-3.4-1.2-6-4-6-8V5Z" /><path d="m7.5 10 1.8 1.8L13 8" /></svg>,
  out: <svg {...sv}><path d="M8 3.5H5A1.5 1.5 0 0 0 3.5 5v10A1.5 1.5 0 0 0 5 16.5h3M12.5 13.5 16 10l-3.5-3.5M16 10H8" /></svg>,
  plus: <svg {...sv}><path d="M10 4v12M4 10h12" /></svg>,
  payments: <svg {...sv}><path d="M5 2.5h10a1 1 0 0 1 1 1v14l-2.5-1.5-2 1.5-1.5-1.2-1.5 1.2-2-1.5L4 17.5v-14a1 1 0 0 1 1-1Z" /><path d="M7.5 7h5M7.5 10h5M7.5 13h3" /></svg>,
  chevron: <svg {...sv}><path d="m8 5 5 5-5 5" /></svg>,
};
