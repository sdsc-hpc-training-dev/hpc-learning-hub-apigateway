export const campus = 'urn:mace:incommon:ucsd.edu';
export const evidence = {
  verified: { idp: campus },
  missing: {},
  conflicting: { idp: 'urn:test:other' },
  expired: { idp: campus, exp: 1 },
  future: { idp: 'urn:test:lab' },
};
export const withdrawPolicy = 'UPDATE public.pilot_policy SET enabled = false';
export const reopenPolicy = 'UPDATE public.pilot_policy SET enabled = true';
