// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zVaultwardenConfigurationResponse = z.object({
    enabled: z.boolean(),
    hasPassword: z.boolean().optional(),
    hasPin: z.boolean().optional(),
    origin: z.string().nullish(),
    revision: z.string().nullish(),
    vaultEmail: z.string().nullish(),
    verifiedVersion: z.string().nullish()
});

export const zVaultwardenTestRequest = z.strictObject({
    origin: z.string()
});

export const zVaultwardenTestResponse = z.object({
    origin: z.string(),
    version: z.string()
});

export const zVaultwardenUnlockResponse = z.object({
    challenge: z.string().nullish(),
    email: z.string().nullish(),
    masterPassword: z.string().nullish()
});

export const zVaultwardenPinRequestWritable = z.strictObject({
    challenge: z.string(),
    masterPassword: z.string(),
    origin: z.string(),
    pin: z.string(),
    revision: z.string(),
    vaultEmail: z.string()
});

export const zVaultwardenUnlockRequestWritable = z.strictObject({
    accountPassword: z.string().nullish(),
    challenge: z.string().nullish(),
    origin: z.string(),
    pin: z.string().nullish()
});

export const zVaultwardenUpdateRequestWritable = z.strictObject({
    enabled: z.boolean(),
    masterPassword: z.string().nullish(),
    origin: z.string(),
    pin: z.string().nullish(),
    revision: z.string().nullish(),
    vaultEmail: z.string().nullish()
});

export const zVaultwardenConfigUpdateBody = zVaultwardenUpdateRequestWritable;

export const zVaultwardenPinUpdateBody = zVaultwardenPinRequestWritable;

export const zVaultwardenConfigTestBody = zVaultwardenTestRequest;

export const zVaultwardenUnlockBody = zVaultwardenUnlockRequestWritable;
