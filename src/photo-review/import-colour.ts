const profiles = new Map<string, 'display-p3' | 'srgb'>([
  [
    'e468e89239fc0493d5e8fb9b014e91b210c6caa73c81edf04c3d21a734f377cc',
    'display-p3',
  ],
  [
    '231752984cd4a5278e1b8d2390fe496767d4511fc81f54e1a5c69ae9ab4c42b5',
    'display-p3',
  ],
  ['c56e1685d888f5edb92fe07f2750f387f8fe8e91b32ff8fb0b56bfbbb9458353', 'srgb'],
  // sRGB IEC61966-2.1 v2.1, used by Windows and older Lightroom exports.
  ['2b3aa1645779a9e634744faf9b01e9102b0c9b88fd6deced7934df86b949af7e', 'srgb'],
]);

export async function profileFingerprint(icc: Uint8Array<ArrayBuffer>) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', icc));
  return Array.from(hash, (value) => value.toString(16).padStart(2, '0')).join(
    '',
  );
}

export async function qualifiedColourProfile(icc: Uint8Array<ArrayBuffer>) {
  const profileSha256 = await profileFingerprint(icc);
  const colorSpace = profiles.get(profileSha256);
  if (!colorSpace)
    throw new Error(
      'This colour profile has not been qualified for faithful JPEG export.',
    );
  return { colorSpace, profileSha256 };
}
