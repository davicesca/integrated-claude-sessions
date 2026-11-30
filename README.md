# claude-sessoes

Diagnóstico das sessões do Claude Desktop (aba Code) quando você usa mais de uma conta no mesmo computador, comandos para levar sessões de uma conta para outra e uma vigia que faz isso sozinha toda vez que você sai do app.

> Projeto independente, sem ligação com a Anthropic. Ele mexe em arquivos internos do Claude Desktop, que não são documentados e podem mudar a qualquer atualização. Toda mudança guarda uma cópia de segurança antes, mas use por sua conta.

`diagnostico`, `contas` e `listar` só leem. `mover`, `trazer`, `desfazer`, `atalho` e `vigiar` só gravam com `--confirmar` (ou `trazer --automatico`, que é o que o atalho roda); sem isso, mostram o que fariam. Os testes garantem as duas coisas: rodam os comandos sem `--confirmar` sobre dados falsos e conferem que nenhum arquivo mudou, e recusam APIs de escrita fora de `src/apply.js` (dados do app, relatório, estado da vigia) e `src/install.js` (atalhos).

## Como usar

Precisa do Node 18 ou mais novo. Não há dependências.

```powershell
git clone https://github.com/davicesca/integrated-claude-sessions.git
cd integrated-claude-sessions
```

```powershell
node bin\claude-sessoes.js              # diagnóstico (padrão)
node bin\claude-sessoes.js contas       # contas e quantas sessões cada uma tem
node bin\claude-sessoes.js listar       # sessões por conta, com observações
node bin\claude-sessoes.js listar --conta 1a2
node bin\claude-sessoes.js --tudo       # mostra todos os itens de cada problema
node bin\claude-sessoes.js --json       # para outras ferramentas

node bin\claude-sessoes.js mover 3f9c2a1b --para 1a2               # mostra o plano, não muda nada
node bin\claude-sessoes.js mover 3f9c2a1b --para 1a2 --confirmar
node bin\claude-sessoes.js trazer                                 # tudo para a conta em que o app vai abrir
node bin\claude-sessoes.js desfazer                               # lista o que foi feito
node bin\claude-sessoes.js desfazer ultimo --confirmar
node bin\claude-sessoes.js atalho --confirmar                     # instala o atalho "Claude com sessões" e a vigia
node bin\claude-sessoes.js vigiar                                 # a vigia está rodando?
node bin\claude-sessoes.js vigiar --confirmar --parar             # para a vigia
```

Para ter o comando `claude-sessoes` no terminal: `npm link` dentro desta pasta.

A conta conectada no app aparece com `*`. Para dar nomes às contas, crie `%USERPROFILE%\.claude-sessoes.json`:

```json
{ "apelidos": { "1a2b3c4d": "Pessoal", "5e6f7a8b": "Empresa" } }
```

O diagnóstico sai com código 1 quando encontra erros, 0 quando não, e 2 se não conseguir rodar.

## Mover uma sessão para outra conta

`mover <sessão> --para <conta>` resolve o caso em que o importar do app falha ou perde as configurações. `<sessão>` é o valor da coluna Id do `listar` ou parte do título. `<conta>` é o começo do id da conta, da organização ou o apelido.

O que ele faz:

1. Copia o registro da sessão para a conta de destino com o mesmo Id, mantendo título, modelo, modo de permissão, esforço e o resto.
2. Tira da cópia o que só vale na conta de origem: ligação com o Remote Control, conectores do claude.ai e o ambiente salvo daquela conta. O app preenche de novo para a conta de destino.
3. Se a conta de destino tem a marca de "apagada" para essa sessão, tira a marca.
4. Arquiva a sessão na conta de origem (`--manter-origem` para não arquivar). Ela fica como reserva e dá para desarquivar no app.

A conversa (`.jsonl`) não é copiada nem mexida: as contas já usam o mesmo arquivo.

Cuidados:

- Sem `--confirmar` é só simulação. Com `--confirmar`, o Claude Desktop precisa estar fechado, inclusive o ícone perto do relógio. Aberto, ele pode regravar os arquivos e desfazer a mudança. `--ignorar-app` pula essa verificação; use só se ela errar.
- Antes de gravar, guarda uma cópia de cada arquivo que vai mudar em `%USERPROFILE%\.claude-sessoes\copias\<id>` (ou `$CLAUDE_SESSOES_DIR\copias`). `desfazer <id> --confirmar` restaura. Se algum arquivo mudou depois da operação, `desfazer` não sobrescreve e diz onde está a versão antiga.
- Se a conta de destino já tem a sessão, ele para e mostra as duas cópias. `--substituir` troca a do destino pela da origem.
- Se a sessão está em mais de uma conta, `--de <conta>` diz de qual copiar.
- Recusa sessões sem pasta própria (as que usam a pasta temporária do app, apagada junto com a sessão) e sessões cuja conversa não existe mais.
- Se a sessão tem worktree, ele continua funcionando no destino. Não apague a cópia arquivada na origem: o app pode apagar o worktree junto.
- Fixação e grupos da barra lateral podem não ir junto.
- Mover não diminui a conversa. Se ela é grande demais para o app retomar, continua sendo.

## Trazer todas as sessões para uma conta

`trazer` faz o `mover` para todas as sessões de uma vez: as sessões ativas nas outras contas vêm para a conta de destino e são arquivadas lá. Sem `--para`, o destino é a conta em que o app vai abrir (a última usada, que aparece com `*`). Assim as sessões seguem você quando troca de conta.

Para cada conversa ativa em outra conta:

- Se ela já está ativa no destino, só arquiva as cópias das outras contas.
- Se não está, traz a cópia usada mais recentemente (trocando uma cópia arquivada no destino, se houver) e arquiva as outras.
- Se você apagou a sessão no destino depois do último uso dela, respeita e deixa onde está.
- Se a mesma sessão aponta para conversas diferentes em contas diferentes, ou se ela seria recusada pelo `mover`, não mexe e lista em "Precisam de você".

Tudo vira uma operação só, com uma cópia de segurança: `desfazer ultimo --confirmar` volta tudo.

## Vigia e atalho: fazer isso sozinho

`atalho --confirmar` instala duas coisas:

- **A vigia**, na inicialização do Windows (`Claude com sessões - vigia`), e já a deixa rodando. Ela espera você sair do Claude Desktop (botão direito no ícone perto do relógio, **Sair**). Quando o app fecha por inteiro, ela roda `trazer --automatico`: o mesmo que `trazer --confirmar`, sem perguntar. Depois disso, abrir o Claude de qualquer jeito, pelo ícone normal inclusive, já mostra as sessões.
- **O atalho "Claude com sessões"**, no Menu Iniciar e na Área de Trabalho (`--inicializacao` também põe na inicialização do Windows). Se você fixou o atalho antigo na barra de tarefas, ele é atualizado também. Abrindo o Claude por ele:
  1. Se o Claude Desktop estiver fechado, faz a mesma arrumação.
  2. Abre o Claude Desktop, mesmo que o passo 1 falhe.
  3. Se a vigia parou, inicia de novo. Se o app já estava aberto e não deu para iniciar a vigia, avisa que é preciso sair pelo ícone perto do relógio.

Fechar a janela no X não fecha o app: ele continua perto do relógio, e nada roda enquanto ele está aberto, porque o app pode regravar os arquivos e desfazer a mudança.

Se trouxe ou arquivou algo, ou achou algo novo que precisa de você, mostra uma notificação do Windows. O que precisa de você só é avisado uma vez. O resultado da última vez fica em `%USERPROFILE%\.claude-sessoes\relatorio.txt`, e um histórico curto em `automatico.log`, na mesma pasta. `vigiar` diz se a vigia está rodando.

A ferramenta é copiada para `%USERPROFILE%\.claude-sessoes\app`, para continuar funcionando se esta pasta mudar de lugar. Rode `atalho --confirmar` de novo para atualizar a cópia (a vigia reinicia com o código novo), e `atalho --remover --confirmar` para tirar tudo (as cópias de segurança ficam).

Por que não em `AppData`: o Claude Desktop da Microsoft Store é um app empacotado. O que um programa rodando dentro dele (o terminal do app, uma sessão do Claude Code) cria direto em `%LOCALAPPDATA%` vai para uma pasta privada do app, `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Local`, que nada fora dele enxerga. A versão anterior instalava em `%LOCALAPPDATA%\claude-sessoes`: instalada de dentro do app, o atalho não achava a ferramenta e falhava sem mostrar erro. O perfil do usuário, o Menu Iniciar e a barra de tarefas não têm esse desvio. Pelo mesmo motivo, a vigia é iniciada pelo Explorer, pelo atalho da inicialização: assim ela roda fora do app mesmo quando quem pede está dentro dele. `atalho --confirmar` tira a cópia antiga de `%LOCALAPPDATA%\claude-sessoes`.

Como a vigia funciona:

- Com o app aberto, ela só confere a cada 2 segundos se o processo principal dele ainda existe, sem abrir outro programa.
- Quando ele some, espera os processos auxiliares fecharem e mais 5 segundos. Se o app abrir de novo nesse tempo (uma atualização, por exemplo), não mexe; fica para a próxima vez que você sair.
- Com o app fechado, procura um `claude.exe` a cada 30 segundos (`tasklist`), e só então confere se é o app.
- Ela grava que está viva em `%USERPROFILE%\.claude-sessoes\vigia.json` a cada 2 minutos. Sem sinal por 5 minutos, conta como parada, e o atalho inicia outra.

Limites:

- Só sabe em qual conta o app vai abrir (a última usada). As sessões vão para a conta em que você estava ao sair. Se você trocar de conta dentro do app, elas vêm na próxima vez que você sair.
- Se o Windows desligar com o app aberto, a vigia não vê o app fechar. As sessões vêm na próxima vez que você sair do app, ou ao abrir pelo atalho.
- Abrindo pelo atalho, o app demora uns 3 a 4 segundos a mais para abrir, o tempo de verificar se ele já está aberto e mover as sessões.
- O ícone dos atalhos vem da pasta da versão instalada do app. Depois de uma atualização do Claude Desktop ele pode ficar em branco; o atalho continua funcionando, e `atalho --confirmar` de novo corrige o ícone.

## Onde o app guarda as sessões

| O quê | Onde (Windows, instalação da Microsoft Store) |
|---|---|
| Registro de cada sessão (título, pasta, modelo…) | `%LOCALAPPDATA%\Claude-Data\claude_<id>\claude-code-sessions\<conta>\<organização>\local_<id>.json` |
| Marca de sessão apagada | mesma pasta, `deleted_<id>` (conteúdo: data da exclusão) |
| A conversa em si | `%USERPROFILE%\.claude\projects\<pasta>\<id da conversa>.jsonl`, **compartilhada por todas as contas** |
| Worktrees das sessões | `claude_<id>\git-worktrees.json` |
| Conta conectada | `claude_<id>\config.json`, campo `lastKnownAccountUuid` |

A importação do app ("Resume deep link: importing CLI session") cria um registro novo, `local_<id da conversa>`, a partir do `.jsonl`. Ela não copia o registro antigo, então título, modelo e configurações se perdem.

## O que o diagnóstico procura

| Código | Gravidade | O que significa |
|---|---|---|
| `registro-invalido` | erro | Um `local_*.json` não pôde ser lido. Se o app estava gravando, rode de novo. |
| `sem-conversa` | erro | A sessão aponta para uma conversa que não existe mais. O histórico não volta. |
| `registro-inconsistente` | aviso | Nome do arquivo diferente do id interno (cópia feita à mão). |
| `conversa-em-outra-pasta` | aviso | A conversa está em `projects/` numa pasta que não corresponde à da sessão. |
| `pasta-inexistente` | aviso | A pasta de trabalho da sessão não existe mais. |
| `conversa-grande` | aviso | Conversa acima de 4 MB (ajuste com `--grande-mb`). O app avisa que a retomada pode falhar. Mostra também o tamanho desde o último resumo automático. |
| `conversa-compartilhada` | aviso | A mesma conversa ativa em mais de uma conta. Todas gravam no mesmo arquivo. Cópias arquivadas não contam. |
| `copia-divergente` | aviso | A mesma sessão em contas diferentes aponta para conversas diferentes. Pode indicar importação que falhou. |
| `apagada-e-viva` | aviso | Marca de exclusão e sessão viva na mesma conta. |
| `worktree-sem-sessao` | aviso | Worktree reservado por uma sessão que não existe em nenhuma conta. |
| `reimportacao-bloqueada` | info | Sessão apagada numa conta e viva em outra. Importar de volta para a primeira pode não funcionar. |
| `conversa-orfa` | info | Conversa que nenhuma conta mostra (sessões do terminal ou do VS Code, ou sobras de sessões apagadas). |

## Limites

- O formato desses arquivos é interno do Claude Desktop, não é documentado e pode mudar em qualquer atualização. As regras acima foram deduzidas dos arquivos e dos logs do app (versão 6.28899.6), não do código-fonte dele.
- O limite de 4 MB vem dos avisos que o app registrou no log (`Large session imported: 4.5MB…`), não de um valor oficial.
- Os campos que `mover` tira da cópia foram escolhidos olhando os registros reais: os que guardam ids da conta, do Remote Control, dos conectores ou dos ambientes salvos por conta. Uma versão nova do app pode criar outros.
- A verificação do app aberto procura o processo do Claude Desktop (no Windows, o `claude.exe` da instalação do app ou com `--type=`). O Claude Code do terminal não conta.
- `trazer --automatico`, pelo atalho, já rodou uma vez nos dados reais (34 sessões trazidas, 12 cópias arquivadas). `mover` e a vigia ainda não, só em simulação e nos testes com dados falsos.
- Testado só no Windows 11, com o Claude Desktop da Microsoft Store. A instalação pelo site e os caminhos e a verificação do app no macOS e no Linux estão previstos, mas não foram verificados.

## Enxugar conversas grandes (pausado)

A ideia era manter só o trecho desde o último resumo automático. Olhando as conversas reais (Claude Code 2.1.330), o registro do resumo aponta para mensagens de antes dele, que continuam em uso depois do resumo (`compactMetadata.preservedSegment`, `preservedMessages`). Cortar tudo antes do resumo quebraria a retomada. Também há muitos tipos de linha internos (`api-request-blob`, `data-flow-records`, `file-history-delta`…) cujo papel não está claro. Antes de cortar qualquer coisa, é preciso entender esses formatos.

## Projetos parecidos

Há outras ferramentas para o mesmo problema. O resumo abaixo vem do README de cada uma (novembro de 2026), sem testar o código delas.

No Windows:

- [claude-code-sessions](https://github.com/craigstoller/claude-code-sessions) (Python, linha de comando e interface gráfica): a mais completa. Copia a sessão para a outra conta (a original continua ativa), guarda as versões anteriores para desfazer, recusa com o app aberto, respeita sessões apagadas e tem diagnóstico. Diz não suportar o Claude Desktop da Microsoft Store.
- [Cloader](https://github.com/FouadDim/Cloader) (Node, linha de comando): copia as sessões para todas as contas, com cópia de segurança e desfazer. O modo automático usa hooks do Claude Code, que rodam ao iniciar uma sessão e ao fim de cada resposta, com o app aberto. Não diz que verifica se o app está aberto.
- [My Shared Claude](https://github.com/gtarun/My-Shared-Claude) (Python, linha de comando): copia as sessões para todas as contas, tira Remote Control e conectores da cópia, faz cópia de segurança com um nível de desfazer e recusa com o app aberto. No Windows é manual, e o autor diz que ainda não testou num Claude Desktop de verdade.
- [cmods-summon](https://github.com/anubhavg-icpl/vibe/tree/master/skills/cmods-summon) (Python, linha de comando): copia ou move as sessões recentes para uma conta, sem cópia de segurança nem verificação do app.

Só no macOS:

- [claude-transplant](https://github.com/vitaliyhayda/claude-transplant) (Node, linha de comando e app na barra de menus): a mais usada. Move em vez de copiar, como este projeto, guarda a original para desfazer e pede para reiniciar o app quando precisa.
- [claude-accounts](https://github.com/jomonkj/claude-accounts) (app na barra de menus): troca de conta e sincroniza as sessões entre elas.
- [ccdejavu](https://github.com/wjames111/ccdejavu) (Go, roda em segundo plano): copia as sessões e as marcas de apagada entre as contas ligadas, poucos segundos depois de cada mudança.
- [restore-desktop-sessions](https://github.com/arunmauryaaa/restore-desktop-sessions) (script): copia para a conta atual as sessões das outras, sem sobrescrever.

Quase todas aparecem na [issue oficial](https://github.com/anthropics/claude-code/issues/48511), fechada por inatividade sem resposta da Anthropic.

O que este projeto faz diferente:

- **Ao sair do app, nunca com ele aberto:** a vigia espera o Claude Desktop fechar por inteiro e só então move as sessões. Quem roda em segundo plano nas outras (ccdejavu, o modo automático do Cloader) mexe com o app aberto.
- **Move em vez de copiar, no Windows:** a cópia na conta de origem é arquivada. Assim só uma conta continua a conversa, que é um arquivo só para todas. Entre as outras, só o claude-transplant faz isso, e ele é só para macOS.
- **Microsoft Store:** funciona com o Claude Desktop instalado pela loja.
- **Sessões apagadas:** respeita a exclusão comparando a data dela com o último uso.
- **Em português.**

## Testes

```powershell
npm test
```

## Licença

MIT. Veja [LICENSE](LICENSE).
