import { requireThat } from '../domain/errors.mjs';

const flag = (value, fallback = false) => {
  requireThat(value === undefined || value === 'true' || value === 'false',
    'PHONE_VERIFICATION_CONFIGURATION', 'Подтверждение телефона не настроено', 503);
  return value === undefined ? fallback : value === 'true';
};

// The current rollout keeps direct booking until phone verification is enabled
// explicitly. Once required, missing providers fail closed.
export function verificationSettings(env = process.env) {
  return {
    required: flag(env.PUBLIC_PHONE_VERIFICATION_REQUIRED, false),
    secret: env.PUBLIC_PHONE_VERIFICATION_SECRET,
    vk: { enabled: flag(env.PUBLIC_PHONE_VK_ENABLED), clientId: env.PUBLIC_PHONE_VK_CLIENT_ID,
      issuer: env.PUBLIC_PHONE_VK_ISSUER, redirectUri: env.PUBLIC_PHONE_VK_REDIRECT_URI },
    telegram: { enabled: flag(env.PUBLIC_PHONE_TELEGRAM_ENABLED), botUsername: env.PUBLIC_PHONE_TELEGRAM_BOT_USERNAME,
      sharedSecret: env.PUBLIC_PHONE_TELEGRAM_RELAY_SECRET },
    sms: { enabled: flag(env.PUBLIC_PHONE_SMS_ENABLED), endpoint: env.PUBLIC_PHONE_SMS_ENDPOINT,
      sharedSecret: env.PUBLIC_PHONE_SMS_SHARED_SECRET },
  };
}

export function publicVerificationSettings(settings = verificationSettings()) {
  return { required: settings.required,
    methods: ['vk','telegram','sms'].filter(method => settings[method].enabled === true) };
}

export function requireVerificationSecret(settings) {
  requireThat(typeof settings.secret === 'string' && Buffer.byteLength(settings.secret) >= 32,
    'PHONE_VERIFICATION_CONFIGURATION', 'Подтверждение телефона временно недоступно', 503);
  return settings.secret;
}
