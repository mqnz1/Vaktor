# Vaktor

![Versão](https://img.shields.io/badge/vers%C3%A3o-4.1.0-blue)

O Vaktor é um cliente de IA para desktop (Electron + TypeScript) com TUI, chat, agente de código, orquestrador em etapas, catálogo unificado de modelos e gestão local de provedores.

O código-fonte é público no modelo **source-available**: você pode ler, auditar, estudar e contribuir, mas revenda, redistribuição comercial ou oferta como produto/serviço concorrente exigem licença comercial. Veja `LICENSE`.

## Assets de marca

- `logo.png` (2048×2048): ícone/símbolo quadrado, usado no Electron (janela), favicon, ícones de empacotamento e avatares.
- `logo2.png` (1774×887): logo completa com o nome Vaktor, mantida como original de referência.
- `logo2-topbar.png` (1449×280): recorte lossless exato de `logo2.png` sem as margens transparentes, usado na barra superior.

## Desenvolvimento local

Pré-requisito: Node.js >= 26.4.0.

```powershell
npm install
npm run electron:dev
```

Para a TUI em terminal:

```powershell
npm run build
npm start
```

Validações usuais:

```powershell
npm run typecheck
npm run smoke
npm run electron:smoke
```

## Configuração de provedores e chaves

Nunca versione segredos. Use apenas arquivos locais ignorados pelo Git:

- `.env` local, criado a partir de `.env.example`, apenas com nomes de variáveis e valores vazios no template público.
- `providers.json` no diretório de dados do usuário do Vaktor, fora do repositório. O botão **Adicionar chave personalizada** abre esse arquivo no Bloco de Notas; o modelo público é `providers.example.json`.

Formato resumido do `providers.json`:

```json
{
  "providers": [
    {
      "id": 1,
      "name": "Echo Free",
      "providerApi": "https://echo.router.merit.systems",
      "chatApi": "https://echo.router.merit.systems/chat/completions",
      "apiKey": "",
      "headers": {}
    }
  ]
}
```

Os modelos são carregados automaticamente da rota `/models` do provedor quando o arquivo é salvo. IDs numéricos omitidos recebem o próximo número sequencial disponível.

## Build Windows

```powershell
npm run electron:dist
```

Os executáveis são gerados em `release\electron\`. Certificados de assinatura, tokens de publicação e qualquer servidor privado de update devem vir somente de variáveis de ambiente externas no momento da release (por exemplo, `CSC_LINK` e `CSC_KEY_PASSWORD`); o build local funciona sem elas, apenas sem assinatura.

<!-- VAKTOR:AUTO_CHANGELOG:START -->

Atualizado em 2026-12-24T17:08:03.114Z — Vaktor v4.1.0 (HEAD c2d2cdd, 2 alteracoes na arvore).

- Teste de modelos por provedor com timeout/cancelamento, backup e restauracao do providers.json.
- Teste de chaves/modelos do Echo Free e pool de chaves com rotacao e cooldown.
- Ferramentas de desktop (apps, OCR, captura de janela), MCP, orquestrador e anexos de PDF/documentos.
- Memoria continua com /memory e /remember; interface enxuta com medidor de contexto.
- Otimizacoes de empacotamento (asar) e sincronizacao automatica deste README no build.

<!-- VAKTOR:AUTO_CHANGELOG:END -->
