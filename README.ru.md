# @hoshinotatsuya/pg-runtime

[![npm](https://img.shields.io/npm/v/@hoshinotatsuya/pg-runtime.svg)](https://www.npmjs.com/package/@hoshinotatsuya/pg-runtime)
[![CI](https://github.com/HoshinoTatsuya/pg-runtime/actions/workflows/ci.yml/badge.svg)](https://github.com/HoshinoTatsuya/pg-runtime/actions/workflows/ci.yml)

[English version](README.md) · [Changelog](CHANGELOG.md)

`db.transaction` drizzle над node-postgres сообщает об успехе транзакции, которую Postgres откатил, а в drizzle-orm
0.45 ещё и теряет соединение пула при отказе BEGIN и возвращает в пул сломанное соединение при отказе ROLLBACK;
`transactionKeepingFailure` выполняет ту же работу с `tx` так, что вы получаете настоящий исход, а соединение либо
исправно, либо уничтожено.

```sh
pnpm add @hoshinotatsuya/pg-runtime drizzle-orm pg
```

<!-- example: examples/replace-db-transaction.ts -->
```ts
import { transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

// query_timeout bounds BEGIN/COMMIT on a frozen network; drizzle({ client }) works on drizzle-orm 0.45 and 1.0.
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, query_timeout: 10_000 });
export const db = drizzle({ client: pool });

// Where you had db.transaction(async (tx) => ...): the same tx, the original failure, a healthy pool.
export const transfer = (from: number, to: number, amount: number) =>
  transactionKeepingFailure(db, async (tx) => {
    await tx.execute(sql`UPDATE accounts SET balance = balance - ${amount} WHERE id = ${from}`);
    await tx.execute(sql`UPDATE accounts SET balance = balance + ${amount} WHERE id = ${to}`);
  });
```

## Почему не X?

| Вместо pg-runtime | Что у него лучше | Что остаётся на вас |
|---|---|---|
| собственный `db.transaction` drizzle на node-postgres | нет лишней зависимости; drizzle-orm 1.0 исправил четыре из семи путей отказа ниже | 0.45: все семь путей отказа ниже; 1.0: COMMIT, на который сервер ответил ROLLBACK, завершается успехом (это issue drizzle, #6572); COMMIT, ответ на который потерян, выглядит обычной ошибкой (так у любого клиента, который только ждёт ответа на COMMIT); вложенный вызов на том же пуле ждёт второе соединение (ошибка использования, о которой drizzle не сообщает, #1687) |
| ручной `pool.connect()` + `BEGIN` / `COMMIT` / `ROLLBACK`, как в [документации node-postgres](https://node-postgres.com/features/transactions) | нет зависимости, каждая строка в вашем коде | этот пример вызывает `client.release()` без аргумента даже после отказа ROLLBACK (истинный аргумент [уничтожает клиента](https://node-postgres.com/apis/pool); без аргумента pg-pool выбрасывает клиента, только если тот уже знает, что сокет закрыт), не вешает слушателя `'error'` на выданного клиента и не смотрит, что ответил COMMIT; вы получаете сырой `PoolClient`, а не `tx` drizzle |
| `drizzle-orm/postgres` — Postgres-драйвер, который входит в drizzle-orm 1.0 (с 1.0.0-rc.6) | первый-партийный; его `db.transaction` бросает ошибку, когда на COMMIT ответили ROLLBACK, а по умолчанию (`txGuard`) отказывает при любом обращении к пулу изнутри колбэка транзакции, включая обычный `db.select`, которого этот пакет не видит; соединение возвращается в `finally`. Проверено на 1.0.0-rc.6 скриптом против Postgres 17.11, а не набором тестов этого пакета | потерянный ответ на COMMIT — обычная ошибка (проверено: сервер ответил `COMMIT`, строка записана); нет сверки состояния сессии за пулером, `withTenant`, advisory-блокировок с таймаутом и повторов. Этот пакет такой драйвер **не поддерживает** |
| транзакции другого клиента: postgres.js, Kysely (Neon serverless и PGlite не проверялись) | оба по умолчанию отклоняют COMMIT, на который ответили ROLLBACK: postgres.js 4 (`TRANSACTION_ROLLED_BACK`, с 4.0.0) и Kysely 0.29.8 / 0.28.19 (`AbortedTransactionError`; ещё и выбрасывает клиента, у которого упал ROLLBACK); postgres.js 3 отклоняет `sql.begin`, если внутри упал любой запрос, даже перехваченный (прочитано в опубликованных исходниках) | потерянный ответ на COMMIT и там обычная ошибка; этот пакет работает только с `Pool` node-postgres под drizzle-orm 0.45 или 1.0 |

### Почему не `db.transaction`?

Что делает `db.transaction` drizzle для node-postgres в каждой линии. Каждая строка проверена на обеих линиях в
[`src/drizzle-own-transaction.db.spec.ts`](src/drizzle-own-transaction.db.spec.ts) (набор идёт по разу на каждую
линию; строка про `'error'` — подсчётом слушателей, а не падением процесса) и прочитана в `node-postgres/session.js`
опубликованного пакета. Этот файл в 0.45.4 побайтно совпадает с 0.45.2, devDependency линии 0.45 здесь. Столбец
«Апстрим» — состояние issue и PR на 2026-12-07.

| `db.transaction` | drizzle-orm 0.45.4 | drizzle-orm 1.0.0-rc.6 | Апстрим | `transactionKeepingFailure` |
|---|---|---|---|---|
| отказ BEGIN | соединение не возвращается в пул никогда: `max` таких отказов подвешивают всё обращение к базе | исправлено: соединение уничтожается | issue [#6341](https://github.com/drizzle-team/drizzle-orm/issues/6341), [#6114](https://github.com/drizzle-team/drizzle-orm/issues/6114) (закрыты, исправлено в 1.0.0-rc.5), [#6622](https://github.com/drizzle-team/drizzle-orm/issues/6622) (уничтожение соединения: исправлено в 1.0.0-rc.6 по release notes, сам issue ещё открыт); для 0.45: PR [#6242](https://github.com/drizzle-team/drizzle-orm/pull/6242), [#6348](https://github.com/drizzle-team/drizzle-orm/pull/6348) (оба открыты) | соединение уничтожается |
| отказ COMMIT, за которым не прошёл ROLLBACK | наружу отказ ROLLBACK, отказ COMMIT теряется | исправлено: наружу отказ COMMIT | заметки к релизу 1.0.0-rc.5; для 0.45: PR [#6348](https://github.com/drizzle-team/drizzle-orm/pull/6348) (открыт) | исходный отказ или `CommitOutcomeUnknownError` (следующие строки) |
| соединение, на котором не прошёл ROLLBACK | возвращается в пул как исправное, пока его сокет выглядит открытым (например, после клиентского `query_timeout`); pg-pool выбрасывает его, только если клиент уже знает, что сокет закрыт | исправлено: освобождается с ошибкой, пул его уничтожает | issue [#6114](https://github.com/drizzle-team/drizzle-orm/issues/6114), [#6341](https://github.com/drizzle-team/drizzle-orm/issues/6341) (закрыты, исправлено в 1.0.0-rc.5); для 0.45: PR [#6120](https://github.com/drizzle-team/drizzle-orm/pull/6120) (открыт) | уничтожается |
| сервер закрывает сессию, пока работа ждёт (`idle_in_transaction_session_timeout`, failover) | у выданного клиента нет слушателя `'error'`: необработанное событие `'error'` роняет процесс | исправлено на время транзакции: слушатель запоминает разрыв; клиент удерживается, пока не завершится колбэк | issue [#6437](https://github.com/drizzle-team/drizzle-orm/issues/6437) (закрыт, исправлено в 1.0.0-rc.5); удержание клиента: [#6701](https://github.com/drizzle-team/drizzle-orm/issues/6701) (открыт) | `TransactionConnectionLostError` с причиной от сервера, когда работа вернётся; до этого клиент удерживается и здесь (см. [Пределы](#гарантии-и-пределы)) |
| COMMIT, на который сервер ответил ROLLBACK (работа перехватила отказ запроса) | завершается успехом, ничего не сохранено | так же | issue [#6572](https://github.com/drizzle-team/drizzle-orm/issues/6572) (открыт), PR [#6574](https://github.com/drizzle-team/drizzle-orm/pull/6574) (открыт) | `CommitRolledBackError` |
| ответ на COMMIT потерян (соединение оборвалось или на медленном COMMIT сработал `query_timeout`) | обычный отказ | так же | это не дефект drizzle: так сообщает любой клиент, который только ждёт ответа на COMMIT | `CommitOutcomeUnknownError`: «могло зафиксироваться», не повторяется ([если ответ на COMMIT потерян](#если-ответ-на-commit-потерян)) |
| вложенный `db.transaction` на том же пуле | ждёт второе соединение: при `max` параллельных вызовах пул встаёт навсегда | так же | issue [#1687](https://github.com/drizzle-team/drizzle-orm/issues/1687): команда drizzle закрыла его 2026-09-24 как взаимную блокировку на уровне пула драйвера («Nothing can be done about it on drizzle side») | `NestedTransactionError` или, по запросу, точка сохранения |

На drizzle-orm 1.0 поверх node-postgres остаются три последние строки. В drizzle 1.0 есть и собственный драйвер
`drizzle-orm/postgres` (строка выше): там COMMIT с ответом ROLLBACK — ошибка, а обращение к пулу изнутри транзакции
запрещено, так что из этих строк остаётся только потерянный ответ на COMMIT, а этот пакет такой драйвер не
поддерживает.

**Проверьте сами.** [`repro/`](repro/README.md) запускает `db.transaction` из drizzle и `transactionKeepingFailure`
рядом, на drizzle-orm 0.45.4 и 1.0.0-rc.6, против настоящих Postgres 17 и PgBouncer: отказ BEGIN, ROLLBACK в ответ
на COMMIT, обрыв после COMMIT, вложенный вызов, сессионный `SET` за пулером. Одна команда: `sh repro/run.sh`
(описание на английском); `REPRO_PG_IMAGE=postgres:19-alpine sh repro/run.sh` гоняет то же на 19.

## Что делает

- Выполняет работу в транзакции на своём соединении пула и отдаёт исходный отказ; соединение возвращается
  исправным или уничтожается ([`transactionKeepingFailure`](#transactionkeepingfailuredb-work-options)).
- Различает «откатилось», «могло зафиксироваться» и «соединение потеряно» отдельными ошибками ([Ошибки](#ошибки)).
- Таймауты и параметры только на транзакцию одним запросом, повтор при конфликте сериализации и взаимоблокировке,
  `AbortSignal` ([Опции](#опции-transactionoptions)).
- Контекст арендатора для RLS только на текущую транзакцию
  ([`withTenant`](#withtenanttx-tenantid-setting--apptenant_id)).
- Транзакционные и сессионные advisory-локи с потолком ожидания ([Advisory-локи](#advisory-локи)).
- Защита для PgBouncer / Odyssey в transaction mode: сессионные команды отвергаются до отправки, изменения
  серверной сессии обнаруживаются после транзакции ([Под пулером](#под-пулером-в-transaction-mode)).
- Уборка сессионного состояния до возврата соединения в пул, по запросу
  ([Сессионное состояние](#сессионное-состояние-соединения-пула)).
- Вложенный вызов на том же пуле отвергается или становится точкой сохранения, но не подвешивает пул
  ([Сырой SQL и точки сохранения](#сырой-sql-и-точки-сохранения)).

Всё проверено на настоящем Postgres (15–19) и настоящем PgBouncer, на drizzle-orm 0.45 и 1.0.

## Содержание

- [Требования](#требования)
- [Быстрый старт](#быстрый-старт)
- [API](#api): [`transactionKeepingFailure`](#transactionkeepingfailuredb-work-options),
  [`withTenant`](#withtenanttx-tenantid-setting--apptenant_id), [advisory-локи](#advisory-локи),
  [сессионное состояние](#сессионное-состояние-соединения-пула), [пулер](#под-пулером-в-transaction-mode),
  [`poolStats`](#poolstatspool--db), [ошибки](#ошибки), [константы и типы](#константы-и-типы)
- [Гарантии и пределы](#гарантии-и-пределы) · [Стоимость](#стоимость) · [Совместимость](#совместимость) ·
  [Поведение при отказе](#поведение-при-отказе) · [Тесты и разработка](#тесты-и-разработка)

## Требования

```sh
pnpm add -D @types/pg
```

Peer-зависимости: `drizzle-orm >=0.45.2 <0.46 || >=1.0.0-rc.6 <1.0.0-rc.7`, `pg ^8.18.0`, необязательно
`@types/pg >=8.15.0`. Node.js ≥ 24. Пакет — CommonJS с раздельными декларациями для `import` (`.d.mts`) и `require`
(`.d.ts`): работает из CommonJS и ESM (`node16`, `nodenext`, `bundler`).

| | drizzle-orm 0.45 (`>=0.45.2 <0.46`) | drizzle-orm 1.0 (`>=1.0.0-rc.6 <1.0.0-rc.7`) |
|---|---|---|
| создание базы | `drizzle({ client: pool })` или `drizzle(pool)` | только `drizzle({ client: pool })`: `drizzle(pool)` принимает пул за объект настроек и создаёт новый пул с настройками по умолчанию (проверено тестом) |
| реляционные запросы в `tx` (`tx.query.*`) | из `schema` (`relations(...)`) | из `relations` (`defineRelations(...)`) |
| `casing` | опция базы, `tx` её наследует | задаётся там, где объявлены таблицы (`pgTableCreator(…, 'snake_case')`), а не у базы; `tx` использует диалект базы |
| формат модулей drizzle-orm | CommonJS и ESM | только ESM: этот CommonJS-пакет загружает его через `require` ES-модуля (Node.js ≥ 22.12, то есть любой Node.js, который поддерживает пакет); тестовая сборка jest (CommonJS) должна преобразовывать файлы drizzle-orm, как это делает [`jest.drizzle-1.config.js`](jest.drizzle-1.config.js) |
| чего всё ещё нет у `db.transaction` | семи строк таблицы выше | поверх node-postgres — трёх последних строк; собственный драйвер drizzle `drizzle-orm/postgres` закрывает две из них (здесь не поддерживается) |
| проверено | полный набор, проверка типов | полный набор (второй прогон), проверка типов |

API самого пакета на обеих линиях одинаковый. Диапазон для 1.0 допускает только тот релиз-кандидат, на котором
идёт набор тестов: пакет собирает транзакцию drizzle из его внутренностей (`db._.session` и конструкторы
`NodePgSession` / `NodePgTransaction`, как это делает `db.transaction`), а они уже менялись между релиз-кандидатами.
Релиз drizzle, который их поменяет, сломает пакет, пока тот не догонит; диапазон сдвигается только после прогона
набора на новой версии (`src/peer-range.spec.ts` держит диапазон равным проверенным версиям).

## Быстрый старт

<!-- код ниже — examples/quick-start.ts: проходит typecheck и исполняется на Postgres в наборе тестов -->
<!-- example: examples/quick-start.ts -->
```ts
import { CommitOutcomeUnknownError, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, serial, text } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

export const orders = pgTable('orders', {
  id: serial('id').primaryKey(),
  customer: text('customer').notNull(),
  total: integer('total').notNull(),
});

export function createDb(connectionString: string) {
  // query_timeout is the only ceiling on BEGIN/COMMIT on a frozen network: always set it.
  const pool = new Pool({ connectionString, max: 10, query_timeout: 10_000 });
  return { pool, db: drizzle({ client: pool }) };
}

type Db = ReturnType<typeof createDb>['db'];

export async function placeOrder(db: Db, customer: string, total: number): Promise<number> {
  try {
    return await transactionKeepingFailure(db, async (tx) => {
      const [row] = await tx.insert(orders).values({ customer, total }).returning({ id: orders.id });
      if (row === undefined) {
        throw new Error('INSERT … RETURNING returned no row');
      }
      return row.id;
    });
  } catch (error) {
    if (error instanceof CommitOutcomeUnknownError) {
      // COMMIT was sent and its answer never came (a broken connection or query_timeout): the order MAY be stored.
      // Look it up by a business key before trying again.
    }
    throw error;
  }
}
```

Для обычного случая этого достаточно: база drizzle (обязательно над `Pool`), работа через `tx`, а там, где важно
«могло зафиксироваться», — обработка `CommitOutcomeUnknownError`. Без опций нет ни повторов, ни лишних запросов:
BEGIN, работа, COMMIT.

### Если ответ на COMMIT потерян

COMMIT отправлен, а ответа нет: соединение оборвалось или клиентский `query_timeout` pg сработал, пока сервер ещё
выполнял медленный COMMIT (отложенные триггеры, синхронная репликация, подвисший диск). По потерянному ответу не
понять, зафиксировалась ли транзакция. Пакет решает только то, что может доказать:

- сервер ответил на COMMIT ошибкой (отложенное ограничение, `40001` при фиксации): эта ошибка, ничего не записано;
- соединение живо, и ROLLBACK сразу после проходит без предупреждения 25P01 («there is no transaction in progress»):
  транзакция была ещё открыта, COMMIT не выполнялся, наружу идёт исходный отказ. В том же сообщении читается
  `client_min_messages`: при `error` (настройка роли, базы или соединения) предупреждение не приходит вовсе, его
  отсутствие ничего не доказывает, и это `CommitOutcomeUnknownError` с пояснением в `detail` (0.11 считала такой
  случай «не выполнялся»; с 0.12.0 проверяется в [`src/connection-failure.db.spec.ts`](src/connection-failure.db.spec.ts));
- всё остальное: `CommitOutcomeUnknownError`, без повторов. Соединение уничтожается, если оно сломано; после
  клиентского таймаута и чистого ROLLBACK оно возвращается в пул.

Сам исход пакет не выясняет. Postgres умеет: запомните номер транзакции в работе и спросите о нём
[`pg_xact_status()`](https://www.postgresql.org/docs/17/functions-info.html) с другого соединения (`committed`,
`aborted`, `in progress`; подготовленные транзакции видны как `in progress`, а для слишком старого номера сервер
вернёт NULL). `pg_current_xact_id()` выдаёт транзакции номер, если его ещё нет, поэтому вызывайте его только там,
где ответ важен. Номер имеет смысл только на том же кластере и той же линии истории: чаще всего ответ теряется при
рестарте или failover, а после failover на асинхронную реплику транзакции может уже не быть; номер, до которого
новый primary ещё не дошёл, — ошибка («transaction ID … is in the future»), а когда дойдёт, `pg_xact_status()`
ответит про другую транзакцию. Где failover возможен, проверяйте сами данные (бизнес-ключ), прежде чем верить ответу;
пример превращает упавший запрос статуса в `unknown`. Набор тестов гоняет его на COMMIT медленнее `query_timeout`
(один раз транзакция фиксируется, другой раз COMMIT отвергнут), на номере впереди сервера и на недоступном сервере
([`src/examples.db.spec.ts`](src/examples.db.spec.ts)):

<!-- example: examples/commit-outcome.ts -->
```ts
import { CommitOutcomeUnknownError, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';

import { type createDb, orders } from './quick-start';

type Handle = ReturnType<typeof createDb>;

/**
 * What Postgres remembers about a transaction: `pg_xact_status()`, or `unknown` when it cannot say
 * (the id is too old, or the lookup itself failed).
 */
export type OrderOutcome =
  | { status: 'committed'; id?: number }
  | { status: 'aborted' | 'in progress' | 'unknown' };

export async function placeOrderFindingOutcome(
  { db, pool }: Handle,
  customer: string,
  total: number,
): Promise<OrderOutcome> {
  let xid: string | undefined;
  try {
    const id = await transactionKeepingFailure(db, async (tx) => {
      // Assigns the transaction id now (the INSERT would anyway) and keeps it outside the transaction.
      const { rows } = await tx.execute<{ xid: string }>(sql`SELECT pg_current_xact_id()::text AS xid`);
      xid = rows[0]?.xid;
      const [row] = await tx.insert(orders).values({ customer, total }).returning({ id: orders.id });
      if (row === undefined) {
        throw new Error('INSERT … RETURNING returned no row');
      }
      return row.id;
    });
    return { status: 'committed', id };
  } catch (error) {
    if (!(error instanceof CommitOutcomeUnknownError) || xid === undefined) {
      throw error;
    }
    return { status: await transactionStatus(pool, xid) };
  }
}

/**
 * `pg_xact_status()` of a transaction id taken with `pg_current_xact_id()`, asked on any connection of
 * the pool (the one COMMIT went out on may be gone). The id means something only on the same cluster
 * and timeline: after a failover to an asynchronous standby the transaction may be gone, an id the new
 * primary has not reached yet is an error ("transaction ID … is in the future"), and once it has, the
 * answer is about another transaction. Where a failover is possible, check the data itself (a business
 * key) before trusting `committed` or `aborted`. A failed lookup is `unknown`, never a guess.
 */
export async function transactionStatus(
  pool: Handle['pool'],
  xid: string,
): Promise<'committed' | 'aborted' | 'in progress' | 'unknown'> {
  let status: string | null | undefined;
  try {
    const { rows } = await pool.query<{ status: string | null }>(
      'SELECT pg_xact_status($1::xid8) AS status',
      [xid],
    );
    status = rows[0]?.status;
  } catch {
    // The server is down or being replaced, or the id is ahead of it (a failover): the outcome is unknown.
    return 'unknown';
  }
  // committed: do not write it again; aborted: nothing stored, safe to retry;
  // in progress: COMMIT is still running (or the transaction is prepared), ask again later.
  if (status === 'committed' || status === 'aborted' || status === 'in progress') {
    return status;
  }
  return 'unknown';
}
```

## API

### `transactionKeepingFailure(db, work, options?)`

```text
transactionKeepingFailure<T, Db extends PoolDatabase, Tx extends TransactionHandle = TransactionOf<Db>>(
  db: Db, work: (tx: Tx, client: PoolClient) => Promise<T>, options?: TransactionOptions,
): Promise<T>
```

Выполняет `work` в транзакции на отдельном соединении пула и возвращает её результат.

- `db` — `drizzle({ client: pool })` (что угодно с пулом pg в `$client`; пул распознаётся по форме, поэтому две
  копии `pg` в монорепозитории не мешают). Иначе — `Error` до запросов.
- `tx` — транзакция drizzle над тем же соединением; наследует диалект (`casing` в 0.45), реляционную конфигурацию
  (`tx.query.*`: `schema` в 0.45, `relations` в 1.0), логгер и кэш базы. Тип выводится из ВАШЕЙ базы:
  `async (tx) => tx.insert(...)` компилируется без аннотаций. Работа, объявившая параметром корневой клиент вместо
  транзакции, не компилируется.
- `client` — `PoolClient` транзакции, для сырого SQL с `$1…$n` в ту же транзакцию. `client.release()`/
  `client.end()` и запрос через `client` или `tx` после возврата работы — `TransactionClientMisuseError`.
- Вложенный `tx.transaction(...)` — точка сохранения, как у drizzle.

Наружу всегда исходный отказ (или `wrapFailure(stage, error)` от него), а соединение либо вернулось в пул исправным,
либо уничтожено.

#### Опции (`TransactionOptions`)

| Опция | По умолчанию | Что делает |
|---|---|---|
| `isolationLevel` | уровень сервера | `ISOLATION_LEVEL.readCommitted` / `repeatableRead` / `serializable` |
| `readOnly` | `false` | `READ ONLY` |
| `deferrable` | `false` | `DEFERRABLE` (действует только в SERIALIZABLE READ ONLY; намеренно не проверяется — уровень может прийти из умолчаний сервера) |
| `lockTimeoutMs`, `statementTimeoutMs`, `idleInTransactionTimeoutMs` | не заданы | таймауты только на транзакцию (`set_config(…, true)`, все одним запросом). Целые `> 0` и `≤ POSTGRES_LIMIT.MAX_TIMEOUT_MS`; `0` — отказ (у Postgres это «без потолка») |
| `localSettings` | не заданы | свои параметры на транзакцию, например `{ 'app.tenant_id': id }`, тем же запросом, что таймауты. Одно имя в двух регистрах — отказ |
| `retry` | выключен | `{ attempts, backoffMs = 25, on = ['serialization', 'deadlock'], when? }` — повтор ВСЕЙ работы (ниже) |
| `signal` | — | `AbortSignal`: отменённый вызов не берёт соединение; ожидание соединения пула и пауза между повторами прерываются. Идущую попытку не прерывает |
| `wrapFailure` | как есть | `(stage, error) => unknown` — во что превратить отказ перед броском (например, в тип ошибки вашей ORM) |
| `nested` | `'refuse'` | вызов внутри работы другой транзакции того же пула: `NESTED_TRANSACTION.refuse` (`NestedTransactionError`) или `.savepoint` |
| `rollbackTimeoutMs` | 5000 (`TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS`) | потолок ROLLBACK и уборки сессии; «молчащее» соединение уничтожается |
| `resetSession` | `false` | убрать сессионное состояние работы до возврата соединения в пул (раздел [«Сессионное состояние»](#сессионное-состояние-соединения-пула)) |
| `sessionBaseline` | `'connect'` | к чему возвращает `resetSession`: `SESSION_BASELINE.connect` или `.defaults`. Только вместе с `resetSession` |
| `transactionPooler` | `false` | защита для PgBouncer/Odyssey в transaction mode (раздел [«Под пулером»](#под-пулером-в-transaction-mode)) |
| `sessionStateCheck` | `true` | сверка состояния после транзакции под `transactionPooler`; только вместе с ним |
| `resetAppSettings` | не заданы | свои параметры (`префикс.имя`), которые после работы, до COMMIT, возвращаются к значению по умолчанию сессии |
| `observer` | — | `{ connectionAcquired({ waitMs }), connectionDestroyed({ stage, error }), attemptFailed({ attempt, stage, error, willRetry }) }` для метрик; отказ наблюдателя проглатывается |

Неверное значение любой опции — отказ до соединения. Под точкой сохранения опции уровня транзакции
(`isolationLevel`, `readOnly`, `deferrable`, таймауты, `retry`, `localSettings`, `resetAppSettings`, `resetSession`,
`sessionBaseline`, `rollbackTimeoutMs`, `sessionStateCheck`) — отказ: они принадлежат внешней. `observer` под точкой
сохранения не вызывается (своего соединения и попыток у неё нет).

**Повтор.** Выключен, пока не задан `retry`. Повтор выполняет работу заново целиком, поэтому она обязана быть
идемпотентной и без внешних побочных эффектов (HTTP, очереди). Причины (`RETRY_REASON`): `serialization` (40001),
`deadlock` (40P01), `lock-timeout` (55P03, в том числе `AdvisoryLockTimeoutError`), `connection-before-work`
(соединение не получено или BEGIN не прошёл по обрыву — безопасно и для неидемпотентной работы).
`retry.when(error, stage)` — своя классификация. SQLSTATE ищется и в цепочке `cause` (`DrizzleQueryError`,
`wrapFailure`). Пауза — full jitter `random × backoffMs × 2^(попытка−1)`. Не повторяются никогда:
`CommitOutcomeUnknownError`, `ManualTransactionControlError`, `SessionStateLeakError`, отказы после отмены `signal`.

<!-- example: examples/transaction-options.ts -->
```ts
import {
  ISOLATION_LEVEL,
  RETRY_REASON,
  TransactionRetryAbortedError,
  transactionKeepingFailure,
} from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

export async function transfer(db: Db, from: number, to: number, amount: number, signal: AbortSignal) {
  try {
    await transactionKeepingFailure(
      db,
      async (tx) => {
        await tx.execute(sql`UPDATE accounts SET balance = balance - ${amount} WHERE id = ${from}`);
        await tx.execute(sql`UPDATE accounts SET balance = balance + ${amount} WHERE id = ${to}`);
      },
      {
        isolationLevel: ISOLATION_LEVEL.serializable,
        lockTimeoutMs: 2_000, // SET LOCAL lock_timeout
        statementTimeoutMs: 30_000, // SET LOCAL statement_timeout
        idleInTransactionTimeoutMs: 60_000, // SET LOCAL idle_in_transaction_session_timeout
        // The WHOLE work runs again on each retry: keep it idempotent and free of external side effects.
        retry: { attempts: 3, backoffMs: 50, on: [RETRY_REASON.serialization, RETRY_REASON.deadlock] },
        signal, // stops waiting for a connection and between retries
        observer: {
          connectionAcquired: ({ waitMs }) => console.log('pool wait', waitMs),
          connectionDestroyed: ({ stage, error }) =>
            console.warn('connection destroyed', stage, error.message),
          attemptFailed: ({ attempt, willRetry }) => console.warn('attempt failed', attempt, willRetry),
        },
      },
    );
  } catch (error) {
    if (error instanceof TransactionRetryAbortedError && error.reason === signal.reason) {
      return; // cancelled between attempts; error.cause holds the last failure (e.g. 40001)
    }
    throw error;
  }
}

/** Work that changes session state (SET, LISTEN, temp tables) — clean the connection before it returns to the pool. */
export function withSessionCleanup(db: Db) {
  return transactionKeepingFailure(
    db,
    async (tx) => {
      await tx.execute(sql`SET search_path = reporting, public`);
      await tx.execute(sql`SELECT 1`);
    },
    { resetSession: true }, // restores the state the connection had after pool.on('connect')
  );
}
```

#### Сырой SQL и точки сохранения

<!-- example: examples/raw-sql-and-savepoints.ts -->
```ts
import { NESTED_TRANSACTION, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

export function markDone(db: Db, jobId: number) {
  // The second argument is the transaction's own PoolClient: raw SQL with $1…$n in the SAME transaction.
  // Never send BEGIN/COMMIT/ROLLBACK through it and never call client.release().
  return transactionKeepingFailure(db, async (tx, client) => {
    await client.query('UPDATE jobs SET status = $1 WHERE id = $2', ['done', jobId]);
    await tx.execute(sql`INSERT INTO job_events (job_id, kind) VALUES (${jobId}, 'done')`);
  });
}

export function auditInsideOuterTransaction(db: Db, jobId: number) {
  return transactionKeepingFailure(db, async () => {
    // A call inside the work of a transaction on the same pool throws NestedTransactionError by default.
    // With nested: savepoint it becomes a SAVEPOINT; its failure rolls back only the inner part.
    await transactionKeepingFailure(
      db,
      async (inner) => {
        await inner.execute(sql`INSERT INTO audit (job_id) VALUES (${jobId})`);
      },
      { nested: NESTED_TRANSACTION.savepoint },
    ).catch(() => undefined);
  });
}
```

### `withTenant(tx, tenantId, setting = 'app.tenant_id')`

Контекст RLS на ТЕКУЩУЮ транзакцию: `set_config(setting, tenantId, true)`. Обычный `SET` остался бы на соединении
пула и уехал бы следующему владельцу. Отказ до запроса: корневой клиент вместо транзакции, пустой идентификатор,
NUL или непарный суррогат в нём (`RangeError`), имя параметра без точки. Тот же контекст без лишнего запроса —
`localSettings`.

<!-- example: examples/tenant-context.ts -->
```ts
import { transactionKeepingFailure, withTenant } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

// RLS policy on the table, for example:
//   CREATE POLICY own ON notes USING (tenant = current_setting('app.tenant_id', true));
export function notesOf(db: Db, tenantId: string) {
  return transactionKeepingFailure(db, async (tx) => {
    await withTenant(tx, tenantId); // set_config('app.tenant_id', tenantId, true): this transaction only
    const result = await tx.execute<{ body: string }>(sql`SELECT body FROM notes ORDER BY body`);
    return result.rows.map((row) => row.body);
  });
}

// The same context without the extra round trip: sent together with the timeouts.
export function notesOfWithoutExtraQuery(db: Db, tenantId: string) {
  return transactionKeepingFailure(
    db,
    async (tx) => (await tx.execute<{ body: string }>(sql`SELECT body FROM notes`)).rows,
    { localSettings: { 'app.tenant_id': tenantId } },
  );
}
```

Проверено под ролью приложения без `SUPERUSER`/`BYPASSRLS` (суперпользователь обходит RLS, и проверка под ним
ничего не доказывает): следующая транзакция того же соединения контекста не видит.

### Advisory-локи

- `withAdvisoryLock(db, key, work, { timeoutMs, pollMs?, signal?, ...опции транзакции })` — `pg_advisory_xact_lock`
  первым оператором транзакции работы, снимается концом транзакции (и при обрыве тоже). Принимает все опции
  `transactionKeepingFailure`, кроме `nested`; `signal` прерывает и ожидание лока, повтор берёт лок заново.
- `withSessionAdvisoryLock(db | pool, key, work, { timeoutMs, pollMs?, signal?, transactionPooler? })` — сессионный
  лок на отдельном соединении; работа идёт ВНЕ транзакции (долгий процесс со своими транзакциями) и получает
  защищённое соединение. После работы — `pg_advisory_unlock` с потолком 5 с; не прошёл или ответил «не держали» —
  соединение уничтожается, лок снимает сервер вместе с сессией. Открытая или прерванная транзакция, оставленная
  работой, — `TransactionLeftOpenError`; разрыв сессии до возврата работы — `AdvisoryLockLostError` (взаимное
  исключение нарушено). Внутри транзакции того же пула — `NestedTransactionError`. С `transactionPooler: true` —
  `PoolerIncompatibleError` (сессионный лок за пулером в transaction mode не работает — нужен `withAdvisoryLock`).

Ключ (`AdvisoryLockKey`): безопасное целое, `bigint` (int8) или строка (`hashtextextended(ключ, 0)`, 64 бита). Не
взят за `timeoutMs` — `AdvisoryLockTimeoutError` (`key`, `timeoutMs`, `code = '55P03'`), работа не запускается.
`pollMs` по умолчанию 50 (`TRANSACTION_DEFAULTS.ADVISORY_LOCK_POLL_MS`).

<!-- example: examples/advisory-locks.ts -->
```ts
import {
  AdvisoryLockTimeoutError,
  withAdvisoryLock,
  withSessionAdvisoryLock,
} from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

/** One invoice run per customer at a time; the lock is released by the end of the transaction. */
export async function runInvoicing(db: Db, customerId: number): Promise<'done' | 'busy'> {
  try {
    await withAdvisoryLock(
      db,
      `invoicing:${customerId}`, // string keys are hashed with hashtextextended (64 bits)
      async (tx) => {
        await tx.execute(sql`UPDATE invoices SET state = 'issued' WHERE customer_id = ${customerId}`);
      },
      { timeoutMs: 5_000 },
    );
    return 'done';
  } catch (error) {
    if (error instanceof AdvisoryLockTimeoutError) {
      return 'busy'; // another session holds the lock; the work did not run
    }
    throw error;
  }
}

/** A long process with its own transactions under a session lock held by a dedicated connection. */
export function rebuildSearchIndex(pool: Pool) {
  return withSessionAdvisoryLock(
    pool,
    'search-index-rebuild',
    async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('DELETE FROM search_index');
        await client.query('INSERT INTO search_index SELECT id, body FROM documents');
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    },
    { timeoutMs: 60_000 },
  );
}
```

### Сессионное состояние соединения пула

Соединение транзакции — соединение ПУЛА: после `release` его получает следующий вызывающий вместе со всем
сессионным, что на нём оставила работа.

| Что оставила работа | Что увидит следующий владелец |
|---|---|
| `SET` без `LOCAL`, `set_config(…, false)` | чужие `search_path`, `statement_timeout`, `app.tenant_id` (RLS!) |
| `pg_advisory_lock` (сессионный) | чужой лок, который никто не снимет до конца сессии |
| `LISTEN` | чужие уведомления |
| `CREATE TEMP TABLE`, курсор `WITH HOLD` | чужие временные объекты |

Предпочтительны формы на транзакцию (`localSettings`, `withTenant`, `SET LOCAL`, `withAdvisoryLock`). Если работа
всё же меняет сессию — `resetSession: true`: после транзакции одним запросом `CLOSE ALL; SET SESSION AUTHORIZATION
DEFAULT; RESET ALL; UNLISTEN *; pg_advisory_unlock_all(); DISCARD TEMP; DISCARD SEQUENCES` (это `DISCARD ALL` без
`DEALLOCATE ALL`, который сломал бы именованные подготовленные операторы pg), затем восстановление базовой линии.
Уборка не прошла — соединение уничтожается.

`sessionBaseline: 'connect'` (по умолчанию) возвращает соединение к состоянию, в котором оно пришло в первую
транзакцию с `resetSession`: заданное в `pool.on('connect')` (`search_path`, `TimeZone`, `SET ROLE`, `LISTEN`)
остаётся. Снимок — один раз на соединение, тем же сообщением, что BEGIN: лишнего обращения к базе нет.
`'defaults'` — к значениям по умолчанию сессии. Ограничения `'connect'`:

- свой параметр (`app.*`), заданный через `SET` на connect, уборка НЕ восстановит — Postgres не показывает свои
  параметры в `pg_settings`. Задавайте такие параметры стартовым пакетом (`options: '-c app.x=…'`) или на транзакцию;
- временный объект, курсор `WITH HOLD` или сессионный лок, уже лежащие на соединении после connect, — отказ первой
  такой транзакции (уборка сняла бы их безвозвратно);
- обработчик connect обязан ставить запросы в очередь синхронно, как в документации pg-pool.

### Под пулером в transaction mode

За PgBouncer или Odyssey в **transaction mode** серверное соединение после каждой транзакции достаётся другому
клиенту, и сессионное состояние, которого пулер не отслеживает, получает он. PgBouncer восстанавливает только
отслеживаемые параметры (`application_name`, `client_encoding`, `DateStyle`, `TimeZone`, `search_path` на Postgres
18 и ещё несколько, плюс значения `track_extra_parameters`, переданные при подключении); собственные `app.*`,
`statement_timeout`, `work_mem` и прочее остаются на серверном соединении. Внести параметр в `track_extra_parameters`
для `SET` не помогает: PgBouncer тогда восстанавливает значение, которое клиент передал при подключении (в startup
packet или `options`), но о `SET` после подключения узнаёт только для параметров, о которых сервер сообщает клиенту
(ParameterStatus), а собственные `app.*`, `statement_timeout` и `work_mem` к ним не относятся, так что такой `SET` всё
равно утекает ([документация PgBouncer](https://www.pgbouncer.org/config.html#track_extra_parameters)).
`server_reset_query_always = 1` заставляет PgBouncer выполнять `DISCARD ALL`
после каждой транзакции: утечка превращается в потерю состояния у всех клиентов ценой ещё одного оператора на
транзакцию. `transactionPooler: true` держит два рубежа:

1. **До отправки — по тексту запроса**: `PoolerIncompatibleError` (`problems: string[]`), запрос до сервера не
   доходит. `SET`/`RESET` без `LOCAL` (в том числе `SET ROLE`, `SET SESSION AUTHORIZATION`), `LISTEN`/`UNLISTEN`,
   `PREPARE`, `DEALLOCATE`, `DISCARD`, `LOAD`, курсор `WITH HOLD`, временные объекты, переживающие транзакцию,
   сессионные advisory-локи и `pg_advisory_unlock_all()`, `dblink_connect`, `pg_replication_origin_session_setup`,
   `set_config`, у которого `is_local` не доказан как `true` (литерал или ЗНАЧЕНИЕ параметра `$n`), именованные
   подготовленные операторы. Комментарии и содержимое строк в разбор не попадают; тело `$…$` — код только там, где
   Postgres его исполняет (`DO`, тело функции, `EXECUTE`). Неразобранный текст — отказ.
2. **После транзакции — по состоянию сервера**: `SessionStateLeakError` (`changes: { kind, item, change }[]`,
   `committed`, `verified`, `probeError`). Снимки идут тем же сообщением, что BEGIN и COMMIT/ROLLBACK, поэтому они с
   одного серверного соединения и без лишних обращений. Сравнивается разница: оставленное чужим клиентом пулера вам
   не вменяется. Ловит встроенные параметры, изменённые из DO-блока, функции или `EXECUTE 'SET …'` (`SET ROLE`,
   `search_path`), но не свои параметры (`app.*`), заданные так же: Postgres не показывает их в `pg_settings` (см.
   список ниже; для них — `resetAppSettings`). Не повторяется никогда; при `committed: true` работа уже
   зафиксирована.

Законные формы проходят оба рубежа: `SET LOCAL`, `SET TRANSACTION`, `set_config(…, true)`, `CREATE TEMP TABLE … ON
COMMIT DROP`, `pg_advisory_xact_lock`, курсор без `WITH HOLD`, `localSettings`, `withTenant`, `withAdvisoryLock`,
любой `isolationLevel`. Первый запрос транзакции — снимок, поэтому вместо `SET TRANSACTION ISOLATION LEVEL` в работе —
опция `isolationLevel`; `SET TRANSACTION SNAPSHOT` не поддерживается. `resetSession` под `transactionPooler` — отказ
(уборка серверных соединений — дело пулера).

`assertPoolerCompatible(pool | db)` на старте проверяет, что параметры старта сессии (`options`,
`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`) не заданы — ни в настройках пула, ни в
строке подключения, ни в `PGOPTIONS`, ни в `pg.defaults`: пулер их отвергает или молча теряет. Читает их тем же кодом,
что сам pg (`pg/lib/connection-parameters`).

`resetAppSettings: ['app.x', …]` — для библиотеки-обёртки со своими параметрами: пакет сам, мимо фильтра (из работы
та же форма — отказ), шлёт `set_config(имя, NULL, false)` для каждого имени, которое есть в сессии. Пропускается,
если транзакция уже прервана (ROLLBACK снимет всё сам).

<!-- example: examples/transaction-pooler.ts -->
```ts
import {
  assertPoolerCompatible,
  PoolerIncompatibleError,
  SessionStateLeakError,
  transactionKeepingFailure,
} from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

// Behind PgBouncer/Odyssey in transaction mode. Fails at startup on startup parameters
// (options, statement_timeout, PGOPTIONS, pg.defaults) that the pooler rejects or silently drops.
export function createPoolerDb(connectionString: string) {
  const pool = new Pool({ connectionString, max: 20, query_timeout: 10_000 });
  assertPoolerCompatible(pool);
  return drizzle({ client: pool });
}

export async function touch(db: ReturnType<typeof createPoolerDb>, id: number) {
  try {
    await transactionKeepingFailure(
      db,
      async (tx) => {
        await tx.execute(sql`SET LOCAL work_mem = '64MB'`); // allowed: transaction-scoped
        await tx.execute(sql`UPDATE items SET touched_at = now() WHERE id = ${id}`);
      },
      { transactionPooler: true, resetAppSettings: ['app.request_reason'] },
    );
  } catch (error) {
    if (error instanceof PoolerIncompatibleError) {
      // A session-level statement (SET without LOCAL, LISTEN, PREPARE, …) was refused before it was sent;
      // error.problems names it, error.queryError?.query is the statement when it went through tx.
    }
    if (error instanceof SessionStateLeakError) {
      // The work changed server session state bypassing the text filter (DO block, function, EXECUTE).
      // error.committed tells whether the work was committed; error.changes lists what changed.
    }
    throw error;
  }
}
```

**Как найти утёкшую настройку.** Там, где видно чужое значение, выполните
`SELECT current_setting('app.tenant_id', true) AS v, (now() = statement_timestamp()) AS own_tx`
отдельным оператором без параметров и вне своей транзакции (psql или `pool.query(text)` без значений). Запрос
опирается на простой протокол: с параметрами (расширенный протокол: Parse, Bind, Execute) Postgres заново ставит
`statement_timestamp()` на каждое сообщение, и `own_tx` выходит false даже в собственной транзакции запроса; внутри
вашего же `BEGIN` он false по определению. Если запустить так: `own_tx = true` — запрос идёт в СВОЕЙ транзакции,
значит непустое `v` — сессионное состояние, оставленное на серверном соединении (ищите `SET` без `LOCAL`);
`own_tx = false` — выданное вам соединение уже несло открытую транзакцию, которую оставил прежний пользователь вашего
же пула (ищите пропущенный `COMMIT` или утёкший BEGIN). PgBouncer в transaction mode никогда не отдаёт серверное
соединение с открытой транзакцией другому клиенту, так что за ним открытая транзакция — всё равно транзакция вашего
пула. [`repro/05-pooler-session-set.mjs`](repro/05-pooler-session-set.mjs) показывает первый случай за PgBouncer.

Чего защита НЕ ловит (названо, чтобы на неё не ссылались):

- свои параметры (`app.*`), заданные через DO/функцию/`EXECUTE`, — Postgres скрывает их из `pg_settings` и
  `SHOW ALL`; для них — `resetAppSettings`;
- состояние последовательностей (`currval`/`lastval`) — его оставляет каждая вставка в `serial`-колонку;
- после `set_config('app.x', …, true)` параметр остаётся ОБЪЯВЛЕННЫМ с пустым значением: у соседа
  `current_setting('app.x', true)` даёт `''`, а не NULL. Политики RLS пишите с `NULLIF(…, '')`;
- повторно взятый сессионный лок, который уже держал другой клиент пулера (`pg_locks` без счётчика);
- `LOAD`, соединения `dblink`/`postgres_fdw`, источник репликации — только по тексту;
- транзакцию, которую работа завершила сама, и отказ COMMIT — сверять не с чем;
- `SET` обработчика connect для параметров, которые пулер не отслеживает (`statement_timeout`, `work_mem`,
  `search_path` ниже Postgres 18), остаётся на серверном соединении — задавайте их на роль/базу или на транзакцию.

Цена: лишних обращений сверка не добавляет, но два её снимка стоят времени сервера. В пяти раундах на каждую ветку
drizzle 2026-12-07 (один INSERT на транзакцию, условия — в разделе [Стоимость](#стоимость)) медиана транзакции при одном
вызывающем выросла с 0,43 мс до 1,77–1,81 мс, а пропускной способности `db.transaction` осталась четверть при одном
вызывающем и около трети при 10 или 50. Снимки читают `pg_locks`, а это на нагруженном сервере стоит каждой сессии:
держите сверку подальше от горячих путей нагруженной базы. Один фильтр текста (`sessionStateCheck: false`) — в пределах
разброса между раундами.

### `poolStats(pool | db)`

`{ total, idle, inUse, waiting }` пула pg — вместе с `observer` отличает «база медленная» от «пул мал».

### Ошибки

Тексты ошибок на английском; сверяйте класс и поля, а не текст.

Ошибка, которую пакет поднимает изнутри запроса (`PoolerIncompatibleError`, `TransactionClientMisuseError` на запрос
через `tx`, чья работа уже закончилась), доходит до вызывающего `transactionKeepingFailure`, `withAdvisoryLock`,
`withTenant` и вложенного (savepoint) вызова сама по себе, и `instanceof` работает, даже если запрос шёл через `tx`.
drizzle оборачивает всё, что бросил его запрос, в свой `DrizzleQueryError`; пакет достаёт из этой обёртки свою
ошибку, а обёртку drizzle оставляет в `error.queryError` (`query` — текст запроса, `params` — его параметры).
Свойство неперечисляемое: его `cause` — сама ошибка. Разворачиваются только ошибки пакета: ошибка сервера через `tx`
остаётся `DrizzleQueryError` из drizzle с ошибкой сервера в `cause`, а ваша собственная обёртка (или результат
`wrapFailure`) бросается как есть. Запрос через `tx`, вызванный вне этих функций (промис, переживший работу), по-прежнему
падает ошибкой drizzle, ошибка пакета — в её `cause`.

| Класс | Когда | Поля | Повтор |
|---|---|---|---|
| `CommitRolledBackError` | сервер ответил на COMMIT ROLLBACK (работа проглотила отказ запроса) | `cause`: ошибка сервера, прервавшая транзакцию (последняя, кроме `25P02`, среди запросов через `tx` или соединение работы), если пакет её видел | нет |
| `CommitOutcomeUnknownError` | COMMIT отправлен, ответа нет (соединение оборвалось или сработал `query_timeout`): **могло зафиксироваться** ([подробно](#если-ответ-на-commit-потерян)) | `cause`, `detail` (почему пакет не смог определить исход, если знает) | никогда |
| `TransactionConnectionLostError` | сервер разорвал сессию во время транзакции (бросается, когда работа вернётся) | `stage`, `cause`, `workError` | только обрыв до начала работы, с `retry.on: ['connection-before-work']` |
| `AdvisoryLockLostError` | разрыв сессии во время работы `withSessionAdvisoryLock` | `lock`, `stage`, `cause`, `workError` | нет |
| `TransactionLeftOpenError` | работа `withSessionAdvisoryLock` оставила открытую или прерванную транзакцию | `lock`, `cause` | нет |
| `AdvisoryLockTimeoutError` | лок не взят за `timeoutMs`; работа не запускалась | `key`, `timeoutMs`, `code = '55P03'` | с `retry.on: ['lock-timeout']` |
| `NestedTransactionError` | вызов внутри транзакции того же пула | — | нет |
| `TransactionClientMisuseError` | `release()`/`end()` в работе или запрос после её конца | `misuse` (`CLIENT_MISUSE`), `queryError` | нет |
| `ManualTransactionControlError` | работа сама послала `COMMIT`/`ROLLBACK` (по предупреждению 25P01) | `cause` | никогда |
| `TransactionRetryAbortedError` | `signal` отменил паузу между повторами | `reason`, `cause` (последний отказ) | — |
| `TransactionCallbackError` | бросил `retry.when` или `wrapFailure` | `callback`, `callbackError`, `cause` | нет |
| `PoolerIncompatibleError` | сессионный оператор или настройка под `transactionPooler` | `problems`, `queryError` | нет |
| `SessionStateLeakError` | состояние серверной сессии изменилось за транзакцию | `changes`, `committed`, `verified`, `probeError` | никогда |
| `Error` / `RangeError` | неверные аргументы или опции, база не над пулом | — | — |

### Константы и типы

Константы (заморожены глубоко): `ISOLATION_LEVEL`, `NESTED_TRANSACTION`, `RETRY_REASON`, `RETRYABLE_SQLSTATE`,
`SESSION_BASELINE`, `SESSION_STATE_KIND`, `CLIENT_MISUSE`, `TRANSACTION_STAGE` (`BEGIN` / `work` / `COMMIT` — стадия
для `wrapFailure`, `retry.when` и наблюдателя), `TRANSACTION_COMMAND`, `TRANSACTION_DEFAULTS`
(`ROLLBACK_TIMEOUT_MS = 5000`, `ADVISORY_LOCK_POLL_MS = 50`, `TENANT_SETTING = 'app.tenant_id'`), `POSTGRES_LIMIT`
(`MAX_TIMEOUT_MS`), `TIMER_LIMIT` (`MAX_DELAY_MS`).

Типы: `TransactionOptions`, `RetryOptions`, `RetryReason`, `TransactionObserver`, `TransactionStage`,
`NestedTransaction`, `SessionBaseline`, `SessionStateChange`, `SessionStateKind`, `AdvisoryLockKey`,
`AdvisoryLockOptions`, `AdvisoryXactLockOptions`, `ClientMisuse`, `PoolDatabase`, `PoolStats`, `SqlExecutor`,
`TransactionHandle`, `TransactionOf<Db>` (тип транзакции вашей базы).

## Гарантии и пределы

Гарантируется (у каждого пункта есть тест на настоящей базе, и он краснеет, если снять правку):

- соединение возвращается в пул исправным или уничтожается — никогда не уходит с открытой транзакцией, непрошедшим
  откатом, сессионным локом или (с `resetSession`) сессионным состоянием работы;
- наружу — исходный отказ; «зафиксировано или нет» не угадывается: если исход неизвестен — `CommitOutcomeUnknownError`;
- параметры на транзакцию не достаются следующему владельцу соединения;
- работа не выполняется дважды, если вы не включили `retry`, а исходы, которые повтор мог бы задвоить, не повторяются.

Пределы:

- **Задайте пулу `query_timeout`.** BEGIN и COMMIT, как и запросы работы, своего потолка не имеют: на замёрзшей сети
  их ограничивает только `query_timeout` pg (без него вызов висит до таймаута TCP ОС). Это клиентский таймер на
  каждый запрос, включая запросы работы: сервер продолжает выполнять оператор, и соединение занято до его конца.
  Ставьте его выше самого долгого законного запроса (или на отдельный запрос), добавьте серверный
  `statement_timeout` и TCP keepalive (`keepAlive`) и учтите, что COMMIT дольше этого таймаута выйдет как
  `CommitOutcomeUnknownError`.
- **Точки сохранения — это подтранзакции.** `nested: 'savepoint'` и `tx.transaction()` drizzle открывают по одной;
  больше 64 в одной транзакции переполняют кэш процесса (`PGPROC_MAX_CACHED_SUBXIDS` в
  `src/include/storage/proc.h` Postgres) и замедляют проверки видимости на загруженном сервере. Где хватает
  `INSERT … ON CONFLICT DO NOTHING`, точка сохранения не нужна.
- `COMMIT; BEGIN` внутри работы не распознаётся: наш COMMIT закрывает вторую транзакцию.
- Распознавание ручного `COMMIT`/`ROLLBACK` опирается на предупреждение 25P01: при `client_min_messages = error` на
  роли его не будет.
- Две копии пакета в одном процессе друг друга не видят (вложенность — по `AsyncLocalStorage` своей копии).
- `signal` не прерывает идущую попытку: работа слушает сигнал сама.
- Идущую работу пакет не бросает. Если она ждёт того, что никогда не ответит, соединение остаётся выданным даже после
  того, как сервер закрыл сессию, а `TransactionConnectionLostError` приходит только когда работа вернётся (drizzle 1.0
  удерживает клиента так же, issue #6701). Проверено 2026-12-07 на 0.11.0 на обеих линиях drizzle: сервер закрыл
  сессию через 300 мс, через 2000 мс вызов всё ещё ждал, одно соединение выдано. Ограничивайте ожидание в работе
  сами: таймауты транзакции могут закрыть сессию на сервере, но не заставят работу вернуться.
- Odyssey не проверялся (нет официального образа); PgBouncer 1.26.1 — проверен.
- **Пакет зависит от внутренностей drizzle.** Транзакция собирается из внутренней сессии drizzle (`db._.session`) и
  конструкторов `NodePgSession` / `NodePgTransaction`, как это делает `db.transaction`; релиз drizzle, который их
  поменяет, сломает пакет, пока тот не догонит. Диапазон peer-зависимостей допускает только проверенные версии
  drizzle ([Требования](#требования)).
- **Только node-postgres.** Собственный драйвер drizzle-orm 1.0 `drizzle-orm/postgres`, postgres.js, Neon serverless
  и PGlite не поддерживаются.
- **Пакет новый.** Первый релиз — 2026-11-21, мейнтейнер один, API до 1.0 и ещё меняется (см. CHANGELOG):
  фиксируйте версию.

## Стоимость

Транзакций в секунду, [`bench/capacity.cjs`](bench/capacity.cjs) 2026-12-07: медиана пяти раундов, в скобках худший и
лучший раунд. Сырой вывод каждого раунда и сводки: [`bench/results/2026-12-07/`](bench/results/2026-12-07/).

| drizzle-orm 0.45.4 | 1 вызывающий | 10 вызывающих | 50 вызывающих |
|---|---|---|---|
| `db.transaction` drizzle | 2 077 (1 837–2 125) | 5 964 (5 208–6 213) | 5 932 (4 910–6 303) |
| `transactionKeepingFailure` | 2 047 (1 818–2 121) | 6 160 (5 529–6 424) | 6 045 (5 257–6 322) |
| + 3 таймаута транзакции | 1 568 (1 423–1 609) | 4 573 (3 905–4 865) | 4 415 (4 071–4 916) |
| + `transactionPooler`, только фильтр текста | 2 030 (1 921–2 133) | 6 035 (5 430–6 240) | 5 870 (5 256–6 251) |
| + `transactionPooler` со сверкой состояния | 518 (430–536) | 2 137 (2 056–2 171) | 2 120 (1 929–2 221) |
| + `resetSession` (defaults) | 1 578 (1 497–1 647) | 4 708 (4 348–4 787) | 4 483 (4 043–4 917) |
| + `resetSession` (состояние после connect) | 1 560 (1 254–1 623) | 4 577 (3 641–4 711) | 4 427 (4 222–4 562) |

| drizzle-orm 1.0.0-rc.6 | 1 вызывающий | 10 вызывающих | 50 вызывающих |
|---|---|---|---|
| `db.transaction` drizzle | 2 100 (1 935–2 160) | 5 896 (5 216–6 375) | 5 985 (5 708–6 338) |
| `transactionKeepingFailure` | 2 122 (1 942–2 144) | 5 864 (5 406–6 391) | 6 266 (5 548–6 413) |
| + 3 таймаута транзакции | 1 566 (1 167–1 634) | 4 275 (3 929–4 860) | 4 401 (4 242–4 815) |
| + `transactionPooler`, только фильтр текста | 1 875 (1 712–2 204) | 5 598 (4 990–6 260) | 5 615 (5 104–6 193) |
| + `transactionPooler` со сверкой состояния | 512 (480–574) | 2 019 (1 803–2 120) | 2 039 (1 666–2 228) |
| + `resetSession` (defaults) | 1 593 (1 316–1 633) | 4 211 (4 045–4 804) | 4 312 (4 282–4 909) |
| + `resetSession` (состояние после connect) | 1 545 (1 200–1 585) | 4 328 (3 958–4 698) | 4 286 (3 775–4 691) |

Условия: ноутбук Apple M4 (macOS, Docker 29.9.3 в Docker Desktop), Node.js 24.22.1, Postgres 17.11 в Docker напрямую:
**без PgBouncer, в том числе для строк `transactionPooler`** — они меряют работу самого пакета (фильтр текста, снимки
состояния), а не пулер. pg-runtime 0.12.0 (0.13.0, который вешает по обработчику отказа на каждый запрос работы, разницы
с ним не показал, см. ниже) с pg 8.23.1 и ветками drizzle-orm из `repro/` (`BENCH_LINE`), пул 10, один
INSERT на транзакцию. Каждый раунд меряет каждый вариант 30 с после 2 с прогрева на очищенной таблице, в порядке,
перемешанном для каждого раунда и числа вызывающих (seed напечатан); каждый раунд — отдельный процесс, ветки шли по
очереди. Строки `resetSession` идут на пуле, обработчик connect которого задаёт `search_path`, `TimeZone` и
`application_name`.

Лучший раунд одной ячейки выше худшего в медиане на 19% и максимум на 40% (1.0.0-rc.6, три таймаута, один
вызывающий: 1 167–1 634), поэтому таблицу стоит читать как диапазоны:

- Обёртка — в пределах 5% от `db.transaction` в обе стороны на обеих ветках, раунды перекрываются. Её цену этот замер
  не показывает.
- Один фильтр текста пулера: в пределах примерно 2% на 0.45.4 (−2,3% при одном вызывающем), на 5–11% ниже на 1.0.0-rc.6, раунды перекрываются. Если он что-то
  и стоит, то меньше примерно десятой доли транзакции из одного INSERT.
- Три таймаута и `resetSession` добавляют по одному запросу на транзакцию и оставили 71–79% пропускной способности.
  Транзакция с большей работой платит тот же один запрос, то есть меньшую долю; это не измерялось.
- Дорогая — сверка состояния сессии: медиана транзакции при одном вызывающем выросла с 0,43 мс до 1,77–1,81 мс,
  осталась четверть пропускной способности при одном вызывающем (24–25%) и около трети при 10 или 50 (34–36%). Если
  это слишком дорого, `sessionStateCheck: false` оставляет один фильтр текста.
- Выше `max` пула транзакции ждут соединения.

0.13.0 против 0.12.0 на drizzle-orm 0.45.4, 2026-12-08, по три чередующихся раунда с ячейками по 10 с
([`bench/results/2026-12-08/`](bench/results/2026-12-08/)): медиана обёртки сдвинулась на +0,5…+2,1%, остальных
вариантов — на −3,7…+7,9%, а базовая строка, где кода пакета нет, между двумя наборами раундов сдвинулась на
−1,6…+3,3%. Разницы этот замер не видит. (Машина в тот день была быстрее; сравнивать стоит внутри набора.)

Чего не покажет простаивающая база на ноутбуке:

- Сверка дважды за транзакцию читает системные представления, в том числе `pg_locks`. Postgres предупреждает, что
  блокировка менеджера блокировок «could have some impact on database performance if this view is very frequently
  accessed» ([`pg_locks`](https://www.postgresql.org/docs/17/view-pg-locks.html)): на нагруженном сервере эту цену
  платит каждая сессия, а не только этот клиент. Держите сверку для тестов, стейджинга и редких путей; на горячих путях
  нагруженной базы — `sessionStateCheck: false`.
- Почему три таймаута стоят отдельного обращения, а снимки нет: таймауты уходят как `set_config($1, $2, true)` с
  параметрами (extended protocol), а несколько команд в одном сообщении несёт только простой протокол, без параметров.
  Значения опций пакет в текст SQL не подставляет, поэтому настройки — отдельный запрос; снимки — постоянный SQL и едут
  в тех же сообщениях, что BEGIN и COMMIT.

Воспроизвести: `sh repro/run.sh` (ставит обе ветки drizzle со сборкой из этого чекаута), затем
`BENCH_LINE=repro/lines/drizzle-0.45 scripts/with-postgres.sh node bench/capacity.cjs` (или `drizzle-1.0`; без
`BENCH_LINE` меряется `dist/` с devDependencies репозитория) и `node bench/capacity.cjs --summary <выводы>`. На вашей
машине и в вашем прогоне числа будут другими.

## Совместимость

- Node.js ≥ 24.
- Postgres 15, 16, 17, 18, 19 (полный набор идёт на каждой, с PgBouncer 1.26.1 перед ней; 19 проверен на 19.0,
  воспроизведения тоже). Postgres ниже 15 не проверялся.
- drizzle-orm `>=0.45.2 <0.46` и `>=1.0.0-rc.6 <1.0.0-rc.7` (полный набор и проверка типов идут на 0.45.2 и 1.0.0-rc.6;
  различия — в разделе [Требования](#требования)), pg `^8.18.0`, TypeScript 5.9 – 7 (матрица потребителей:
  `commonjs`, `node16`, `nodenext`, `bundler` + ESM, `nodenext` + ESM, последние drizzle-orm/pg, TypeScript 7; с
  ts-jest 29; ставит drizzle-orm 0.45 и 1.0.0-rc.6, потребители CommonJS и ESM на каждой).

## Поведение при отказе

Пакет закрыт по умолчанию: то, что нельзя доказать безопасным, отвергается, а не пропускается.

- Неверные опции, неизвестное значение перечисления, пустой арендатор, база не над пулом — отказ до соединения.
- Под `transactionPooler` неразобранный текст запроса — отказ; `set_config` с `is_local`, не доказанным как `true`, —
  отказ.
- Соединение в неизвестном состоянии (откат не прошёл, уборка не прошла, снятие лока не ответило, опрос по потолку)
  уничтожается, а не используется снова.
- Неизвестный исход COMMIT сообщается как неизвестный, а не как отказ или успех.

## Тесты и разработка

```sh
pnpm install
pnpm test               # поднимает postgres:17 и PgBouncer 1.26.1 в docker, гонит набор группами, дважды
pnpm run test:consumers # пакует пакет и компилирует его в одноразовых проектах потребителей
pnpm typecheck          # исходники и examples/, против drizzle-orm 0.45 и 1.0
pnpm lint
pnpm build
sh repro/run.sh         # воспроизведения таблицы «Почему не db.transaction?», см. repro/README.md
```

`pnpm test` нужен Docker. Jest идёт через `jest-groups`: группы не больше 300 тестов, не больше двух воркеров,
строго одна за другой; пропущенные тесты — отказ. Набор идёт дважды, прогон за прогоном
([`scripts/test-drizzle-lines.sh`](scripts/test-drizzle-lines.sh)): против drizzle-orm 0.45 (devDependency корня) и
против 1.0 (пакет рабочего пространства `test-deps/drizzle-1`,
[`jest.drizzle-1.config.js`](jest.drizzle-1.config.js)). Спеки только для одной линии называются `*.drizzle-045.*`
или лежат в `test-deps/drizzle-1/specs`. Заданы `PG_TEST_URL` и `PG_POOLER_URL` (адрес суперпользователя Postgres и
та же база через PgBouncer в transaction mode с одним серверным соединением на базу) — docker не нужен;
`PG_TEST_IMAGE` — другой образ Postgres. `test:consumers` нужен доступ к реестру npm.

## Безопасность

Об уязвимостях сообщайте закрыто, как описано в [SECURITY.md](./SECURITY.md); пожалуйста, не открывайте для этого публичный issue.

## Лицензия

[MIT](LICENSE) © 2026 Hoshino Tatsuya
