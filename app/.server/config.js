const { CONTAINER_APP_NAME, CONTAINER_APP_ENV_DNS_SUFFIX, CONTAINER_APP_PORT, PORT } = process.env;

export const containerAppHostname = CONTAINER_APP_NAME && CONTAINER_APP_ENV_DNS_SUFFIX
  ? `${CONTAINER_APP_NAME}.${CONTAINER_APP_ENV_DNS_SUFFIX}`
  : undefined;
export const port = Number((containerAppHostname && CONTAINER_APP_PORT) || PORT || 4317);
