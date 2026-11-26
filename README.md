# Recebe Certo

## Executar neste computador

1. Instale o Node.js 20 ou mais recente.
2. Abra `Abrir Recebe Certo.bat`. Ele inicia o servidor numa janela separada, espera a página ficar disponível e abre o navegador. Se o servidor já estiver rodando, apenas abre o app.
3. Na primeira execução, crie o usuário e a senha do gerente no terminal. Use uma senha única com pelo menos 12 caracteres.
4. Para encerrar o servidor, pressione Ctrl+C na janela `Recebe Certo - Servidor`.

O banco local fica em `data/store.json`. Faça backups pela área Gerente e mantenha uma cópia fora deste computador.

## Hospedar com HTTPS

O servidor Node não termina TLS. Para uso pela internet, publique-o somente atrás de um proxy reverso com certificado HTTPS válido. O proxy deve encaminhar `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto: https` e definir `X-Forwarded-For` com o endereço real do cliente; mantenha a porta do Node inacessível diretamente pela internet.

Configure no ambiente do servidor:

- `NODE_ENV=production`
- `HOST=127.0.0.1` e `PORT=8000` (ou uma porta interna equivalente)
- `TRUST_PROXY=1`
- `COOKIE_SECURE=1`
- `DATA_DIR` apontando para um volume persistente e protegido
- Na primeira inicialização, `RECEBE_ADMIN_USERNAME` e `RECEBE_ADMIN_PASSWORD` para criar o gerente. A senha deve ter pelo menos 12 caracteres; remova essas variáveis secretas depois da criação.

Use `node server.js` como comando de inicialização.

Use um único processo Node por arquivo de dados. Restrinja o acesso ao volume e faça backups periódicos. Sem um volume persistente, uma reinicialização ou troca de instância pode perder os dados.
