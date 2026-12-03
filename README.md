# Reserva de Quadras de Tênis

Aplicativo web para o cliente **consultar disponibilidade, reservar e pagar** quadras online,
com **painel administrativo** para preços, bloqueios e agenda.

Vem configurado com **5 quadras de saibro + 1 de cimento** (editável no painel).

## Como funciona

**Cliente** (`/`)
1. Escolhe o dia (até 30 dias à frente).
2. Vê a grade quadra × horário com o preço de cada hora; ocupados aparecem riscados.
3. Seleciona até 6 horários (pode misturar quadras), informa nome, WhatsApp e e-mail.
4. Os horários ficam **segurados por 15 min** enquanto paga (Pix, cartão ou boleto via Mercado Pago).
5. Pagamento aprovado → reserva confirmada. Não pagou no prazo → horário volta a ficar livre.

**Administrador** (`/admin.html`)
- **Agenda do dia**: quem reservou, contato, situação do pagamento, receita do dia, cancelamento.
- **Bloqueios**: reservar horários para aula, manutenção, torneio (uma quadra ou todas).
- **Tabela de preços**: regras por quadra/tipo de piso, dias da semana e faixa de horário, com pré-visualização.
- **Quadras e configurações**: nomes, piso, ativar/desativar quadra, horário de funcionamento, prazo de pagamento.

### Regras de preço
Cada regra diz: *"para [todas / saibro / cimento / quadra X], nos dias [...], das HH às HH, custa R$ Y por hora"*.
Quando mais de uma regra vale para o mesmo horário, vence a **mais específica** (quadra > piso > todas).
Horário sem regra = fechado. Tabela inicial (ajuste no painel):

| | Seg–Sex 06h–17h | Seg–Sex 17h–23h | Sáb/Dom 06h–23h |
|---|---|---|---|
| Saibro (1–5) | R$ 80 | R$ 120 | R$ 110 |
| Cimento (6) | R$ 60 | R$ 90 | R$ 80 |

## Rodando

Requer Node.js 22.13+.

```bash
npm install
ADMIN_PASSWORD=uma-senha-forte npm start
```

Abra http://localhost:3000 (cliente) e http://localhost:3000/admin.html (painel).

Sem configuração do Mercado Pago o app roda em **modo de pagamento simulado** (botão "Simular pagamento aprovado"), ideal para testar.

### Ativando o pagamento real (Mercado Pago)

1. Crie uma aplicação em https://www.mercadopago.com.br/developers/panel e copie o **Access Token** (use o de teste primeiro).
2. Publique o app num endereço HTTPS público (o Mercado Pago precisa chamar o webhook).
3. Inicie com:

| Variável | Descrição |
|---|---|
| `MP_ACCESS_TOKEN` | Access Token do Mercado Pago |
| `PUBLIC_URL` | Endereço público do app, ex.: `https://reservas.seuclube.com.br` |
| `ADMIN_PASSWORD` | Senha do painel (padrão `admin123` — **troque!**) |
| `PORT` | Porta (padrão 3000) |
| `DB_PATH` | Arquivo do banco SQLite (padrão `data/quadras.db`) |

O pagamento é confirmado pelo webhook `POST /api/webhooks/mercadopago` (o app sempre re-consulta o pagamento na API
do Mercado Pago, não confia no conteúdo da notificação) e também quando o cliente volta do checkout.

## Garantias importantes
- **Sem reserva dupla**: um índice único no banco impede duas reservas ativas no mesmo horário/quadra, mesmo com cliques simultâneos.
- **Preço calculado no servidor** — o cliente não consegue alterar o valor.
- **Pagamento após expirar**: se o horário ainda estiver livre, a reserva é recuperada; se não, aparece um alerta de **estorno** no painel.
- Cancelamento de reserva paga pelo painel também gera alerta para fazer o estorno no Mercado Pago.

## Testes
```bash
npm test
```

## Estrutura
```
src/server.js    API (pública, admin, webhook)
src/db.js        banco SQLite, tabelas e dados iniciais
src/pricing.js   cálculo de preço por quadra/dia/hora
src/payments.js  Mercado Pago e pagamento simulado
public/          telas: reserva, pagamento, confirmação e painel
test/            testes automatizados
```

## Próximos passos sugeridos
- Envio de confirmação por WhatsApp/e-mail.
- Cadastro/login de clientes e histórico de reservas.
- Política de cancelamento pelo próprio cliente (com reembolso automático).
- Planos de mensalistas / horários fixos semanais.
