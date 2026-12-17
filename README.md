# Vaktor

O Vaktor é um cliente de IA para desktop (Electron + TypeScript) com TUI, chat, modo de código/agente, orquestrador em etapas, catálogo unificado de modelos e gestão local de provedores.

O código-fonte é público no modelo **source-available**: você pode ler, auditar, estudar e contribuir, mas revenda, redistribuição comercial ou oferta como produto/serviço concorrente exigem licença comercial. Veja `LICENSE`.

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
- `providers.json` no diretório de dados do usuário do Vaktor, fora do repositório. O botão **Adicionar chave personalizada** abre esse arquivo no editor padrão; o modelo público é `providers.example.json`.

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

Atualizado em 2026-12-17T02:29:49.827Z (HEAD fbe9019, 18 alteracoes na arvore).

- Vaktor Installer enxuto de primeira execucao (5 etapas, runtime em %LOCALAPPDATA%\Vaktor).
- Aprendizado continuo com /memory, /remember e memoria por projeto.
- Interface sem logs visiveis; geracao via /generate (Images/Videos) e aba Local de modelos.
- Otimizacoes de empacotamento (asar) e sincronizacao automatica deste README no build e no commit.

<!-- VAKTOR:AUTO_CHANGELOG:END -->
