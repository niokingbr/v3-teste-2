import { handleOptions, corsHeaders } from '../_shared/cors.ts';
import { getCredentials, saveTokens, insertAuditRecord, validateAndConsumeState } from '../_shared/db.ts';
import { httpRequest } from '../_shared/http-client.ts';

function mask(value: string | null | undefined): string {
  if (!value) return '';
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

// POST /Api/v3/oauth/token com Basic auth (base64 client_id:client_secret) e
// grant_type=authorization_code&code=... — formato exato conforme
// developer.bling.com.br/aplicativos. Feito inteiramente no servidor: o
// client_secret nunca é enviado ao navegador.
Deno.serve(async (req: Request) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const errorParam = url.searchParams.get('error');

  const creds = await getCredentials('bling');
  const backTo = (creds?.extra as Record<string, unknown> | null)?.frontend_admin_url as string | undefined;
  const redirectBase = backTo || '/';

  if (errorParam || !code) {
    await insertAuditRecord({
      module: 'integrar',
      description: 'Falha na autorização OAuth do Bling',
      result: 'error',
      details: { error: errorParam || 'code ausente' },
    });
    return new Response(null, { status: 302, headers: { ...corsHeaders, Location: `${redirectBase}?bling=error&reason=${encodeURIComponent(errorParam || 'code_ausente')}` } });
  }

  const stateCheck = await validateAndConsumeState('bling', state);
  if (!stateCheck.ok) {
    await insertAuditRecord({
      module: 'integrar',
      description: 'Callback OAuth do Bling rejeitado: state inválido (possível CSRF)',
      result: 'error',
      details: { reason: stateCheck.reason },
    });
    return new Response(null, { status: 302, headers: { ...corsHeaders, Location: `${redirectBase}?bling=error&reason=state_invalido` } });
  }

  if (!creds?.client_id || !creds?.client_secret) {
    return new Response(null, { status: 302, headers: { ...corsHeaders, Location: `${redirectBase}?bling=error&reason=credenciais_nao_configuradas` } });
  }

  const basic = btoa(`${creds.client_id}:${creds.client_secret}`);
  const result = await httpRequest<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
    token_type: string;
  }>('https://api.bling.com.br/Api/v3/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: '1.0',
      Authorization: `Basic ${basic}`,
    },
    body: `grant_type=authorization_code&code=${encodeURIComponent(code)}`,
    source: 'bling',
    operation: 'oauth_exchange',
  });

  if (!result.ok || !result.data?.access_token) {
    await insertAuditRecord({
      module: 'integrar',
      description: 'Falha ao trocar authorization_code por token no Bling',
      result: 'error',
      details: {
        error: result.error,
        status: result.status,
        response: result.data,
        sent: {
          source: 'bling',
          grant_type: 'authorization_code',
          client_id: mask(creds.client_id),
          client_secret: mask(creds.client_secret),
        },
      },
    });
    return new Response(null, { status: 302, headers: { ...corsHeaders, Location: `${redirectBase}?bling=error&reason=troca_token_falhou` } });
  }

  const expiresAt = new Date(Date.now() + result.data.expires_in * 1000).toISOString();
  await saveTokens('bling', {
    access_token: result.data.access_token,
    refresh_token: result.data.refresh_token,
    expires_at: expiresAt,
  });

  await insertAuditRecord({
    module: 'integrar',
    description: 'Bling conectado com sucesso via OAuth',
    result: 'success',
    details: { expires_at: expiresAt },
  });

  return new Response(null, { status: 302, headers: { ...corsHeaders, Location: `${redirectBase}?bling=connected` } });
});
