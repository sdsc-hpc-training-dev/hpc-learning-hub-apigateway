interface Evidence {
  verified: boolean;
  country: string;
  category: string;
  active: boolean;
  until: number;
}
export const accepted = (e: Evidence, now: number) =>
  e.verified === true &&
  e.active === true &&
  e.until > now &&
  e.country === 'US' &&
  ['academic', 'laboratory', 'research'].includes(e.category);
