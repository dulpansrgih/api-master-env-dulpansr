export function GET() {
  return Response.json({
    service: 'Dulpansr Environment Vault Gateway',
    status: 'online',
    message: 'Gateway aktif. Gunakan endpoint project untuk melihat status; environment hanya dikirim kepada consumer dengan ENV_VAULT_KEY yang valid.',
    endpoint: '/v1/{id-slug}',
  }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
