# Política de Segurança

## Versões suportadas

| Versão | Suporte |
| --- | --- |
| `3.3.x` | Sim |
| anteriores a `3.3` | Não |

## Como reportar uma vulnerabilidade

Não abra uma issue pública para vulnerabilidades. Use o canal privado do
GitHub Security Advisories:

https://github.com/mqnz1/Vaktor/security/advisories/new

Inclua, quando possível:

- versão do Vaktor e sistema operacional;
- interface usada (TUI, Electron ou CLI);
- passos para reproduzir;
- impacto esperado e observado;
- logs ou provas de conceito sem credenciais reais.

O mantenedor fará a triagem inicial e responderá pelo próprio advisory. Evite
divulgar detalhes publicamente antes da correção e da coordenação da divulgação.

## Escopo

O Vaktor executa comandos locais, acessa arquivos do projeto e pode usar
credenciais de provedores de IA. São considerados dentro do escopo:

- execução de comandos fora das permissões configuradas;
- leitura ou escrita indevida de arquivos e segredos;
- bypass de confirmação de ações destrutivas;
- exposição de chaves, sessões ou dados locais;
- falhas no sandbox ou no isolamento do navegador automatizado;
- vulnerabilidades no instalador ou no processo de atualização.

## Boas práticas para usuários

- Nunca versione o `.env`, `settings.ini`, `secrets.bin` ou bancos locais.
- Revogue e rotacione qualquer chave que possa ter sido exposta.
- Execute o Vaktor com o menor nível de permissão necessário.
