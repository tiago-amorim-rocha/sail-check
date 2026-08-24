import { z } from "zod";

const isoDate = z.string().datetime({ offset: true });

export const emergencyContactChannelsSchema = z.enum(["sms", "push", "sms,push"]);

export const locationInputSchema = z
  .object({
    clientPointId: z.string().uuid().optional(),
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    accuracyM: z.number().finite().nonnegative().max(100_000),
    capturedAt: isoDate,
    altitudeM: z.number().finite().min(-1_000).max(20_000).nullable().optional(),
    speedMps: z.number().finite().nonnegative().max(200).nullable().optional(),
    headingDeg: z.number().finite().min(0).max(360).nullable().optional(),
  })
  .strict();

export const bootstrapSchema = z
  .object({
    code: z.string().min(24).max(512),
    deviceLabel: z.string().trim().min(1).max(80),
  })
  .strict();

export const startSessionSchema = z
  .object({
    boatName: z.string().trim().min(1).max(80),
    boatModel: z.string().trim().min(1).max(80),
    homePort: z.string().trim().min(1).max(160),
    routeNote: z.string().trim().max(500).default(""),
    expectedReturnAt: isoDate,
    checkinIntervalSeconds: z.union([
      z.literal(60),
      z.literal(600),
      z.literal(900),
      z.literal(1200),
      z.literal(1800),
    ]),
    graceSeconds: z.union([z.literal(20), z.literal(180), z.literal(300), z.literal(600)]),
    foregroundLocationEnabled: z.boolean().default(true),
    keepAwake: z.boolean().default(false),
    testMode: z.boolean().default(false),
    notifyContactAtStart: z.boolean().default(false),
    acknowledgedWarnings: z.array(z.string().max(80)).max(10).default([]),
    initialLocation: locationInputSchema.optional(),
  })
  .strict();

export const checkinSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    location: locationInputSchema.optional(),
  })
  .strict();

export const locationUploadSchema = z
  .object({
    source: z.literal("foreground_watch"),
    location: locationInputSchema.extend({ clientPointId: z.string().uuid() }),
  })
  .strict();

export const endSessionSchema = z
  .object({
    notifyContact: z.boolean().default(true),
  })
  .strict();

export const sosSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    location: locationInputSchema.optional(),
  })
  .strict();

export const pushSubscriptionSchema = z
  .object({
    endpoint: z
      .string()
      .url()
      .max(2048)
      .refine((value) => new URL(value).protocol === "https:", "Push endpoint must use HTTPS."),
    p256dh: z.string().min(20).max(512),
    authSecret: z.string().min(8).max(256),
  })
  .strict();

export const pushSubscriptionLookupSchema = pushSubscriptionSchema
  .pick({ endpoint: true })
  .strict();

export const contactInvitationSchema = z
  .object({
    expiresInMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(15),
  })
  .strict();

export const contactEnrollmentSchema = z
  .object({
    pairingToken: z.string().min(43).max(512),
    deviceLabel: z.string().trim().min(1).max(80),
  })
  .strict();

export const contactPushTestSchema = z
  .object({
    clientRequestId: z.string().uuid(),
  })
  .strict();

export const contactPushTestConfirmationSchema = z.object({}).strict();

export const emptyJsonSchema = z.object({}).strict();

export const testAlertSchema = z
  .object({
    clientRequestId: z.string().uuid(),
  })
  .strict();

export type LocationInput = z.infer<typeof locationInputSchema>;
export type StartSessionInput = z.infer<typeof startSessionSchema>;
export type CheckinInput = z.infer<typeof checkinSchema>;
export type ContactInvitationInput = z.infer<typeof contactInvitationSchema>;
export type ContactEnrollmentInput = z.infer<typeof contactEnrollmentSchema>;
export type ContactPushTestInput = z.infer<typeof contactPushTestSchema>;
export type EmergencyContactChannels = z.infer<typeof emergencyContactChannelsSchema>;
