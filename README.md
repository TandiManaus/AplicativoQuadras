# Reserva de Quadras de Tênis

Aplicativo web para o cliente **consultar disponibilidade, reservar e pagar** quadras online, com
**confirmação por WhatsApp**, área **"Minhas reservas"**, **cancelamento com estorno automático**,
**mensalistas** (horário fixo semanal) e **painel administrativo**.

Vem configurado com **5 quadras de saibro + 1 de cimento** (editável no painel).

## Funcionalidades

**Cliente** (`/`)
1. Escolhe o dia e vê a grade quadra × horário com o preço de cada hora.
2. Seleciona até 6 horários (pode misturar quadras).
3. Entra com o **celular**: recebe um **código de 6 dígitos no WhatsApp** (não precisa de senha).
4. Paga por Pix, cartão ou boleto (Mercado Pago). Os horários ficam segurados por 15 min.
5. Recebe a **confirmação no WhatsApp** e, algumas horas antes do jogo, um **lembrete**.

**Minhas reservas** (`/minhas-reservas.html`)
- Próximos jogos, histórico, horários fixos (para mensalistas) e mensalidades pendentes.
- **Cancelar**: até X horas antes do jogo (padrão 24h) com **estorno integral automático**. Reserva ainda não paga pode ser cancelada a qualquer momento.

**Administrador** (`/admin.html`)
- **Agenda do dia**: reservas, mensalistas, bloqueios, receita do dia, cancelamento (com ou sem estorno).
- **Mensalistas**: cadastra o horário fixo semanal (reserva todas as semanas do período automaticamente,
  avisando datas que já estavam ocupadas), **envia o link de pagamento da mensalidade pelo WhatsApp**,
  marca como "recebido" quando pago em dinheiro e encerra o plano liberando os horários futuros.
- **Tabela de preços**: regras por quadra/tipo de piso, dias da semana e faixa de horário, com pré-visualização.
- **WhatsApp**: situação da integração, mensagem de teste e histórico de tudo que foi enviado (com reenvio em caso de falha).
- **Logo e anunciantes** (em Quadras e configurações): logo 2×2 cm no topo de todas as telas e 3 espaços de
  anunciantes 3×3 cm (com link) na página de reserva, na reserva confirmada e em Minhas reservas.
- **Configurações**: nome do clube, horário de funcionamento, prazo para pagar, prazo de cancelamento,
  antecedência do lembrete e WhatsApp do clube (aparece no rodapé das mensagens).

### Mensagens de WhatsApp enviadas automaticamente

| Quando | Mensagem |
|---|---|
| Cliente pede para entrar | Código de acesso (6 dígitos, vale 10 min) |
| Pagamento aprovado | ✅ Reserva confirmada (quadras, dia, horário, valor, código) |
| X horas antes do jogo | ⏰ Lembrete (também para mensalistas) |
| Reserva cancelada | ❌ Cancelamento + informação do estorno |
| Admin clica "Cobrar" | 💳 Link de pagamento da mensalidade |
| Mensalidade paga | ✅ Pagamento recebido |

Nenhuma mensagem é enviada em duplicidade, e as que falham são reenviadas automaticamente (até 3 tentativas).

### Regras de preço
Cada regra: *"para [todas / saibro / cimento / quadra X], nos dias [...], das HH às HH, custa R$ Y por hora"*.
Vence a regra **mais específica** (quadra > piso > todas). Horário sem regra = fechado. Tabela inicial:

| | Seg–Sex 06h–17h | Seg–Sex 17h–23h | Sáb/Dom 06h–23h |
|---|---|---|---|
| Saibro (1–5) | R$ 80 | R$ 120 | R$ 110 |
| Cimento (6) | R$ 60 | R$ 90 | R$ 80 |

## Rodando no computador (teste)

Requer Node.js 22.13+.

```bash
npm install
ADMIN_PASSWORD=teste CLUB_TIMEZONE=America/Manaus npm start
```

Abra http://localhost:3000 (cliente) e http://localhost:3000/admin.html (painel, senha `teste`).

Sem configurar nada, o app roda em **modo de teste**: o pagamento é simulado (botão "Simular pagamento aprovado")
e as mensagens de WhatsApp não são enviadas — aparecem no terminal e na aba WhatsApp do painel. O código de
acesso aparece na própria tela para facilitar o teste.

## Configurando o WhatsApp

Escolha **uma** das opções e preencha as variáveis correspondentes (veja `.env.example`).

### Opção A — Z-API (mais simples para começar)
Usa um número de WhatsApp comum (recomendado: um chip só para o clube, com WhatsApp Business no celular).
1. Crie uma conta em https://z-api.io e crie uma **instância**.
2. No celular do clube: WhatsApp → Aparelhos conectados → Conectar aparelho → leia o **QR Code** da Z-API.
3. Copie para o app: `ZAPI_INSTANCE_ID`, `ZAPI_TOKEN` e o **Client-Token** (Segurança) em `ZAPI_CLIENT_TOKEN`.
4. No painel do app, aba **WhatsApp**, envie uma mensagem de teste para o seu celular.

> A Z-API é um serviço pago e não oficial. Para mensagens de reserva (volume baixo, para quem pediu) funciona bem;
> não use o número para mensagens em massa, pois o WhatsApp pode bloqueá-lo.

### Opção B — API oficial do WhatsApp (Meta)
Mais burocrática, porém oficial e sem risco de bloqueio.
1. Em https://business.facebook.com crie/verifique a empresa e, em https://developers.facebook.com, um app do tipo
   *Business* com o produto **WhatsApp**. Cadastre o número do clube.
2. Gere um **token permanente** (usuário do sistema) → `WHATSAPP_TOKEN`; copie o **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`.
3. Em *Gerenciador do WhatsApp → Modelos de mensagem*, crie e aguarde a aprovação dos modelos abaixo (idioma **Português (BR)**):

| Nome do modelo | Categoria | Texto sugerido |
|---|---|---|
| `codigo_acesso` | Autenticação | (modelo padrão de código, com botão "Copiar código") |
| `reserva_confirmada` | Utilidade | Olá, {{1}}! Sua reserva está confirmada: {{2}}. Total pago: {{3}}. Código: {{4}}. Bom jogo! |
| `lembrete_reserva` | Utilidade | Olá, {{1}}! Lembrete da sua quadra: {{2}}. Te esperamos! |
| `reserva_cancelada` | Utilidade | Olá, {{1}}. A reserva {{2}} foi cancelada. {{3}} |
| `cobranca_mensalidade` | Utilidade | Olá, {{1}}! Mensalidade de {{2}} do seu horário fixo ({{3}}): {{4}}. Pague em: {{5}} |
| `mensalidade_paga` | Utilidade | Olá, {{1}}! Recebemos o pagamento da mensalidade de {{2}} ({{3}}). Obrigado! |

## Configurando o pagamento (Mercado Pago)
1. Em https://www.mercadopago.com.br/developers/panel crie uma aplicação e copie o **Access Token**
   (teste primeiro com o de *teste*, depois troque pelo de *produção*).
2. Defina `MP_ACCESS_TOKEN` e `PUBLIC_URL` (endereço público do app, com https).

O pagamento é confirmado pelo webhook `POST /api/webhooks/mercadopago` (o app sempre re-consulta o pagamento
na API do Mercado Pago) e também quando o cliente volta do checkout. Estornos são feitos pela API de reembolsos.

## Publicando na internet

O app precisa de: um servidor com Node 22 (ou Docker), **um disco persistente** para o banco de dados
(arquivo SQLite) e **HTTPS** (exigido pelo Mercado Pago).

### Opção 1 — Railway / Render (sem servidor próprio)
1. Crie um projeto apontando para este repositório do GitHub (ele detecta o `Dockerfile`).
2. Adicione um **Volume** montado em `/data` (é onde fica o banco — sem isso, as reservas somem a cada atualização).
3. Cadastre as variáveis de `.env.example` (no mínimo `ADMIN_PASSWORD`, `PUBLIC_URL`, `CLUB_TIMEZONE`).
4. Gere o domínio público (ou aponte o seu, ex.: `reservas.seuclube.com.br`) e coloque-o em `PUBLIC_URL`.

### Opção 2 — VPS com Docker
```bash
docker build -t quadras .
docker run -d --name quadras --restart unless-stopped -p 3000:3000 \
  -v quadras-dados:/data --env-file .env quadras
```
Coloque um proxy com HTTPS na frente (ex.: Caddy: `reservas.seuclube.com.br { reverse_proxy localhost:3000 }`).

### Backup
Todo o sistema está no arquivo `/data/quadras.db`. Faça cópia diária (ex.: `sqlite3 /data/quadras.db ".backup backup.db"`).

## Variáveis de ambiente

| Variável | Descrição |
|---|---|
| `ADMIN_PASSWORD` | Senha do painel (**obrigatória** em produção) |
| `PUBLIC_URL` | Endereço público, ex.: `https://reservas.seuclube.com.br` |
| `CLUB_TIMEZONE` | Fuso do clube: `America/Manaus`, `America/Sao_Paulo`... (padrão: São Paulo) |
| `NODE_ENV` | `production` em produção (esconde o código de teste da tela) |
| `MP_ACCESS_TOKEN` | Access Token do Mercado Pago |
| `ZAPI_INSTANCE_ID`, `ZAPI_TOKEN`, `ZAPI_CLIENT_TOKEN` | WhatsApp via Z-API |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE_LANG` | WhatsApp via API oficial |
| `PORT` | Porta (padrão 3000) |
| `DB_PATH` | Arquivo do banco (padrão `data/quadras.db`; no Docker `/data/quadras.db`) |

## Garantias importantes
- **Sem reserva dupla**: índice único no banco impede duas reservas ativas no mesmo horário/quadra.
- **Preço calculado no servidor** — o cliente não consegue alterar o valor.
- **Login sem senha** por código no WhatsApp: códigos expiram em 10 min, máximo 5 tentativas, reenvio a cada 60 s.
- **Pagamento após expirar**: se o horário ainda estiver livre, a reserva é recuperada; se não, aparece alerta de estorno no painel.
- **Estorno que falhar** (ex.: saldo insuficiente no Mercado Pago) vira alerta no painel para fazer manualmente.
- **Atualizações do banco** são automáticas e preservam os dados existentes.

## Demonstração sem servidor
`npm run demo` gera em `demo/dist` uma versão que roda inteira no navegador: as mesmas telas e o mesmo
código do servidor (`src/`), com banco SQLite no navegador, pagamento e WhatsApp simulados e dados de exemplo.
Serve para mostrar o sistema antes de contratar hospedagem, WhatsApp e Mercado Pago.

## Testes
```bash
npm test
```

## Estrutura
```
src/server.js    API pública, login e área do cliente
src/admin.js     API do painel (agenda, preços, mensalistas, WhatsApp)
src/orders.js    confirmação de pagamento, cancelamento e estorno
src/whatsapp.js  envio (Z-API / Meta / simulado), fila e textos das mensagens
src/jobs.js      tarefas a cada minuto: lembretes, expiração, reenvios
src/db.js        banco SQLite e migrações
src/pricing.js   preços, datas, fuso e telefone
src/payments.js  Mercado Pago e pagamento simulado
public/          telas
test/            testes automatizados
```
