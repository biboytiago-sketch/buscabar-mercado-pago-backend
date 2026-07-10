# Deploy no Render

Este projeto foi preparado para rodar no Render com dois servicos:

- `buscabar-web`: frontend Flutter Web
- `buscabar-mercado-pago-backend`: backend Node do Mercado Pago

## Como publicar

1. Suba este projeto para GitHub.
2. Entre no Render.
3. Clique em `New` > `Blueprint`.
4. Conecte o repositorio.
5. O Render vai ler o arquivo `render.yaml`.
6. Confirme a criacao dos dois servicos.

## Variaveis importantes no backend

Configure no servico `buscabar-mercado-pago-backend`:

- `FIREBASE_PROJECT_ID`
- `FIREBASE_SERVICE_ACCOUNT_JSON`
- `MERCADO_PAGO_ACCESS_TOKEN`
- `BACKEND_PUBLIC_URL`
- `CORS_ALLOWED_ORIGINS`
- `MERCADO_PAGO_SUCCESS_URL`
- `MERCADO_PAGO_PENDING_URL`
- `MERCADO_PAGO_FAILURE_URL`

## Valores recomendados

Depois que o Render gerar as URLs:

- `BACKEND_PUBLIC_URL` = URL publica do backend no Render
- `CORS_ALLOWED_ORIGINS` = URL publica do frontend no Render
- `MERCADO_PAGO_SUCCESS_URL` = URL do frontend, por exemplo `https://seu-frontend.onrender.com`
- `MERCADO_PAGO_PENDING_URL` = URL do frontend
- `MERCADO_PAGO_FAILURE_URL` = URL do frontend

## Observacao

O frontend foi configurado com Docker para evitar problemas de build do Flutter Web no Render.
