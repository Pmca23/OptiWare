# Página de admin + segurança (OptiWare)

Copia estes ficheiros por cima dos do projeto, com os mesmos caminhos:

| Ficheiro | O que mudou |
|---|---|
| `ui/admin.html` | **NOVO.** Página de administração (só papel admin): resumo de segurança, utilizadores (criar, alterar password/papel, apagar, desbloquear), estado dos armazéns e registo de auditoria. Atualiza sozinha a cada 5 s. |
| `ui/index.html` | Link "Administração" no cabeçalho (só aparece a admins) e mensagem clara quando o login é bloqueado (429). |
| `app/src/central.js` | Rotas `/admin/users` (GET, POST, DELETE), `/admin/users/:u/unlock`, `/admin/security`. Login: bloqueia a conta 15 min após 5 tentativas falhadas, valida o input e regista o IP no `audit_log`. Remove o cabeçalho `X-Powered-By`. Avisa no log se o `JWT_SECRET` for o de desenvolvimento. |
| `app/src/common.js` | Erros 500 devolvem só "erro interno" (não mostram detalhes da BD/código ao cliente). |
| `lb/gateway.conf` | nginx: limite de pedidos por IP (login 10/min, APIs 30/s), cabeçalhos de segurança (CSP, X-Frame-Options, nosniff, Referrer-Policy), esconde versões, limita o tamanho dos pedidos, passa o IP real ao backend. |
| `docker-compose.yml` | Segredos lidos do `.env` (com os valores antigos como fallback, por isso nada parte); consola do RabbitMQ só acessível a partir do próprio PC (`127.0.0.1:15672`). |
| `.env.example`, `.gitignore` | **NOVOS.** Modelo dos segredos; o `.env` real não vai para o Git. |

## Testar

```bash
cp .env.example .env          # opcional: muda os valores (openssl rand -hex 32)
docker compose down -v        # -v só se mudaste ADMIN_PASSWORD (as passwords só se aplicam ao criar a BD)
docker compose up -d --build
```

1. Abre `http://localhost:8000`, entra como `admin` e clica em **Administração** (ou abre `http://localhost:8000/admin.html`).
2. Cria um utilizador (ex.: `joana`, password com 8+ caracteres, papel operador).
3. Bloqueio: na página de login erra a password da `joana` 5 vezes; à 6.ª aparece "conta bloqueada". Na página de admin ela aparece como **bloqueada**, com botão **Desbloquear**.
4. Permissões: entra como `operador` e abre `/admin.html`: a página recusa ("só para administradores"). Na API:
   ```bash
   TOKEN=$(curl -s localhost:8080/auth/login -H 'content-type: application/json' -d '{"username":"operador","password":"operador123"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')
   curl -s localhost:8080/admin/users -H "Authorization: Bearer $TOKEN"     # -> sem permissão (403)
   ```
5. Limite de pedidos do gateway:
   ```bash
   for i in $(seq 20); do curl -s -o /dev/null -w "%{http_code} " localhost:8080/auth/login -H 'content-type: application/json' -d '{"username":"x","password":"x"}'; done
   # -> alguns 401 e depois 429 (Too Many Requests)
   ```
6. Cabeçalhos: `curl -sI localhost:8000/admin.html` mostra `Content-Security-Policy`, `X-Frame-Options: DENY`, etc.

Nota: se mudares as passwords no `.env`, os botões de "contas de teste" no ecrã de login da `index.html` deixam de acertar. Para a demonstração podes deixar os valores por omissão.
