# Contribuindo com o Vaktor

Obrigado pelo interesse em contribuir. O projeto usa TypeScript, Node.js e
Electron, com foco em uma CLI/TUI e em uma interface desktop.

## Requisitos

- Node.js `>= 26.4.0`
- npm
- Git

## Preparando o ambiente

```bash
npm ci
cp .env.example .env
```

Preencha apenas as chaves de API que pretende usar. Nunca faça commit do `.env`
nem de qualquer arquivo com credenciais.

## Desenvolvimento

```bash
npm run dev
npm run electron:dev
```

## Antes de abrir um pull request

Execute:

```bash
npm run typecheck
npm run build
```

Se a alteração afetar um subsistema específico, rode também o smoke
correspondente, por exemplo:

```bash
npm run smoke:tools
npm run smoke:agent
npm run smoke:electron
```

## Diretrizes

- Mantenha o TypeScript estrito e evite `any` desnecessário.
- Siga o estilo e a arquitetura existentes.
- Não inclua segredos, caminhos pessoais ou dados de sessões reais.
- Atualize a documentação quando alterar comportamento público.
- Prefira mudanças pequenas e focadas, com descrição clara do problema e da
  solução.
- Abra uma issue antes de mudanças grandes ou que alterem a arquitetura.

## Pull requests

Inclua no PR:

- resumo da mudança;
- como ela foi validada;
- impacto em segurança, permissões ou compatibilidade;
- capturas de tela quando houver mudança visual.

## Segurança

Não reporte vulnerabilidades em issues públicas. Siga o
[SECURITY.md](SECURITY.md).

## Licença

Ao contribuir, você concorda que sua contribuição será licenciada sob a licença
ISC deste repositório.
