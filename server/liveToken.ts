/**
 * Ephemeral token config for the browser-direct Live connection (/api/gemini/token).
 *
 * CL-15 wants only the model locked. With `liveConnectConstraints` set and no `lockAdditionalFields`, the SDK sends
 * `bidiGenerateContentSetup` without a `fieldMask`, and the API then takes the whole setup from the token and ignores
 * the client's setup message (https://ai.google.dev/api/live, AuthToken.fieldMask). The call's systemInstruction
 * (today's lesson, English-only rule) never reached the model on the direct path (12/1 call). `lockAdditionalFields: []`
 * makes the SDK send `fieldMask: "model"`, so only the model is locked and the client still sets the rest.
 */
export function buildLiveTokenConfig(model: string, now: number = Date.now()) {
  return {
    uses: 1,
    expireTime: new Date(now + 30 * 60 * 1000).toISOString(),
    newSessionExpireTime: new Date(now + 60 * 1000).toISOString(),
    liveConnectConstraints: { model },
    lockAdditionalFields: [] as string[],
  };
}
