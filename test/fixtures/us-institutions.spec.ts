import { accepted } from './us-institution-policy';
it('allows only verified US education, laboratory or research in the future fixture', () => {
  const now = Date.now();
  const university = {
    country: 'US',
    category: 'academic',
    verified: true,
    active: true,
    until: now + 1,
  };
  for (const category of ['academic', 'laboratory', 'research'])
    expect(accepted({ ...university, category }, now)).toBe(true);
  for (const patch of [
    { country: 'CA' },
    { category: 'personal' },
    { country: '' },
    { active: false },
    { until: now },
    { verified: false },
  ])
    expect(accepted({ ...university, ...patch }, now)).toBe(false);
});
