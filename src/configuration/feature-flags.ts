export function privateFeaturesEnabled(
  value = process.env.ENABLE_PRIVATE_FEATURES,
): boolean {
  return value?.trim().toLowerCase() === 'true';
}

export function accountsEnabled(value = process.env.ENABLE_ACCOUNTS): boolean {
  return value === 'true';
}
