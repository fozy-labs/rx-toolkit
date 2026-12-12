# Query API

API — центральный объект, управляющий ресурсами и командами.


## Создание API

```typescript
import { createApi } from '@fozy-labs/rx-toolkit';
import { reactHooksPlugin } from '@fozy-labs/rx-toolkit/react';

const api = createApi({
    keyPrefix: 'my-app', // (опционально) префикс для всех ключей ресурсов
    plugins: [
        reactHooksPlugin(), // (опционально) подключаем React Hooks плагин для удобного использования в React-приложениях
    ],
});
```


## Опции API

| Опция                | Тип                       | По умолчанию      | Описание                                                                                                                        |
|----------------------|---------------------------|-------------------|---------------------------------------------------------------------------------------------------------------------------------|
| `invalidateOn` | `TInvalidateOnOptions<unknown, unknown>` | — | Политика автоматической ревалидации по фокусу, восстановлению сети и интервалу; ресурсы могут переопределять отдельные ключи. См. [руководство](../usage/auto-revalidation.md). |
| `environmentDriver` | `IEnvironmentDriver \| null` | `browserEnvironmentDriver()` | Источник видимости, фокуса и подключения. `null` отключает события среды, но интервалы продолжают работать. |
| `keyPrefix`          | `string` \| `null`        | `undefined`       | Префикс, который добавляется ко всем ключам ресурсов и команд, создаваемых через этот API.                                      |
| `plugins`            | `IPlugin[]`               | `[]`              | Массив плагинов, которые будут использоваться этим API.                                                                         |
| `serializeArgs`      | `(args: TArgs) => string` | `stableStringify` | Функция сериализации аргументов в строку.                                                                                       |
| `resourceRetentionTime` | `number` \| `false` \| `((args: unknown, state) => number \| false)` | `60_000 ms`       | Время удержания кэша ресурсов. `false` — не удалять. Функция вычисляется на каждом переходе записи в удержание; `state` — состояние записи ресурса без варианта `idle`, `args` типизированы `unknown` (опция общая для всех ресурсов API). Собственный `retentionTime` [ресурса](./resource.md#опции) заменяет её целиком — функция уровня API тогда не вызывается. См. [время удержания записи][удержание]. |
| `commandRetentionTime`  | `number` \| `false` \| `((args: unknown, state) => number \| false)` | `0`               | Время удержания кэша команд. `false` — не удалять. Функция вычисляется на каждом переходе записи в удержание; `state` — состояние записи команды без варианта `idle`, `args` типизированы `unknown`. Собственный `retentionTime` [команды](./command.md#опции) заменяет её целиком. См. [время удержания записи][удержание]. |
| `initialSnapshot`    | `TApiSnapshot` \| `null`  | `null`            | Начальный [снимок] состояния всех ресурсов (для SSR или гидрации).                                                              |
| `snapshotValidTime`  | `number` \| `false`       | `false`           | Время валидности данных в снимке. `false` - данные в [снимке][снимок] считаются всегда валидными.                               |
| `onCacheEntryAdded`  | `TLifecycleHookOption<(args, ctx) => void>` | —                 | Хук жизненного цикла уровня API — вызывается при создании любой кэш-записи. Принимает один хук или их массив. См. [lifecycle hooks][lifecycle]. |
| `onQueryStarted`     | `TLifecycleHookOption<(args, ctx) => void \| Promise<void>>` | — | Хук жизненного цикла уровня API — вызывается при каждом запуске `queryFn`. Принимает один хук или их массив. См. [lifecycle hooks][lifecycle]. |
| `mapError`           | `(error: unknown, ctx: TErrorContext) => TError` | `identity` | Нормализует любую сырую ошибку запроса/мутации в типизированную. Тип возвращаемого значения становится `TError` — типом поля `error` во всех состояниях ресурсов и команд. См. [Типизация ошибок](#типизация-ошибок-maperror). |

## Методы API

| Метод            | Опции                                      | Возвращаемое значение                  | Описание                                                        |
|------------------|--------------------------------------------|-----------------------------------------|-----------------------------------------------------------------|
| `createResource` | `options: TResourceOptions<TArgs, TData>`  | `IApiResource<TPlugins, TArgs, TData>`  | Создаёт новый [ресурс].                                        |
| `unstable_createProjectionResource` | `options: TProjectionResourceOptions<...>` | `IApiResource<TPlugins, TArgs, TItem[]>` | Создаёт [проекционный ресурс][проекционный ресурс] — обёртку над ресурсом с кэшем на уровне элементов. |
| `createCommand`  | `options: TCommandOptions<TArgs, TData>`   | `IApiCommand<TPlugins, TArgs, TData>`   | Создаёт новую [команду][команда].                               |
| `getSnapshot()`  | -                                          | `TApiSnapshot`                          | Получает текущий [снимок] состояния всех [ресурсов][ресурс].    |
| `resetAll()`     | -                                          | `void`                                  | Сбрасывает все ресурсы и очищает сохранённый снимок.            |


## Типизация ошибок (`mapError`)

По умолчанию поле `error` в состояниях ресурсов и команд имеет тип `unknown` — так же, как ловится любая ошибка в JS. Опция `mapError` уровня API позволяет привести любую сырую ошибку к единому типизированному виду. Функция вызывается **ровно один раз** на каждый провал — в тот момент, когда ошибка входит в состояние записи кэша, — поэтому один и тот же нормализованный экземпляр видят все потребители: состояние сцепления/хука, реджект `ensure()` / `fetch()`, бросок в Error Boundary у Suspense-хука и конверт `TTriggerResult` у мутаций. Тип, который возвращает `mapError`, автоматически выводится в `TError`.

```typescript
import { createApi } from '@fozy-labs/rx-toolkit';
import { NetError } from 'foundation/net';

class NetUnknownError extends Error {
    constructor(readonly original: unknown) {
        super('net unknown');
    }
}

const api = createApi({
    mapError: (error) => (NetError.is(error) ? error : new NetUnknownError(error)),
    // Итоговый TError: NetError | NetUnknownError
});

const user = api.createResource({ queryFn: fetchUser });

// error типизирован как NetError | NetUnknownError | null
const { error } = user.useResource(userId);
if (error && NetError.is(error)) {
    // error сужен до NetError
}
```

### Контекст (`TErrorContext`)

Вторым аргументом `mapError` получает метаданные об ошибке и, для запроса ресурса, действие повтора. Поле `source` сужает тип контекста:

| Поле        | Тип                        | Описание                                                         |
|-------------|----------------------------|-----------------------------------------------------------------|
| `source`    | `'query'` \| `'command'`   | Что породило ошибку — запрос ресурса или мутация команды.        |
| `args`      | `unknown`                  | Аргументы, с которыми выполнялась упавшая операция.              |
| `entryKey`  | `string`                   | Сериализованный ключ кэш-записи.                                 |
| `key`       | `string` \| `undefined`    | Ключ ресурса/команды, если он задан.                            |
| `retry`     | `() => void`               | Только при `source === 'query'`: повторяет упавший запрос. Для команды вызовите `execute` заново. |

### Гарантии

- **Идентичность по умолчанию.** Без `mapError` потребители получают исходную ошибку, а `TError` остаётся `unknown`.
- **Один вызов, один экземпляр.** Маппинг происходит на единственной границе — в точке, где провал входит в состояние записи кэша; downstream все видят один и тот же экземпляр.
- **`retry` привязан к конкретному провалу.** Запускает повтор сразу и сохраняет ошибку в состоянии на время запроса. Вызов внутри `mapError`, после повторного запуска, инвалидации, восстановления, новой ошибки или удаления записи ничего не делает.
- **`retry` удерживает запись** до появления первого результата (данных или ошибки) либо до отмены запроса. После результата действует [отсрочка удаления](./resource-clutch.md#whensettled), чтобы отложенный сброс `ErrorBoundary` успел прочитать его.
- **Ошибки жизненного цикла мутаций тоже мапятся.** Если кэш-запись команды удаляется до завершения мутации (повторный `execute` с тем же ключом, `reset()` / `resetAll()`), реджект `Command.execute` и конверт `TTriggerResult` получают `CacheEntryRemovedError`, пропущенный через `mapError`, — типизация `TError` не нарушается. Класс `CacheEntryRemovedError` экспортируется публично: закладывайте в маппер ветку для него (или общий fallback для неизвестных ошибок).
- **Прерванные запросы не мапятся.** Отменённый ран — это управление потоком, а не провал запроса; он не доходит до состояния записи и не попадает в `mapError`. Реджекты `ensure()` / `fetch()` при удалении записи также остаются сырым `CacheEntryRemovedError` — эти каналы не типизированы `TError`.
- **Бросок в `mapError` не ломает запись.** Если сам `mapError` бросит — падение логируется в `console.error`, а в состояние идёт исходная (сырая) ошибка.
- **Дискриминированные состояния.** Состояния ресурсов и команд — дискриминированные объединения: `state.hasError` сужает `error` до `TError` (без `| null`), `state.hasData` — `data` до `TData`. См. [сцепление ресурса](./resource-clutch.md#состояние-tresourceclutchstate) и [сцепление команды](./command-clutch.md#состояние-tcommandclutchstate).
- **Низкоуровневый `$queryFulfilled`** (контекст `onQueryStarted`) реджектится **сырой** ошибкой — он отражает необработанный исход запроса; нормализованная ошибка появляется на состоянии и в конверте мутации.

### Повтор запроса в Error Boundary

Сохраните `ctx.retry` в нормализованной ошибке, чтобы вызвать его из обработчика события. Передайте в `ProfileFallback` пойманную ошибку и функцию сброса вашего `ErrorBoundary`:

```tsx
import { createApi } from '@fozy-labs/rx-toolkit';

class RetryableQueryError extends Error {
    constructor(cause: unknown, readonly retry: () => void) {
        super(cause instanceof Error ? cause.message : 'Не удалось загрузить данные', { cause });
    }
}

const api = createApi({
    mapError: (cause, ctx) =>
        ctx.source === 'query' ? new RetryableQueryError(cause, ctx.retry) : cause,
});

function ProfileFallback({ error, reset }: { error: unknown; reset: () => void }) {
    if (!(error instanceof RetryableQueryError)) return <p>Не удалось загрузить профиль</p>;

    return (
        <button onClick={() => {
            error.retry();
            reset();
        }}>
            Повторить запрос
        </button>
    );
}
```

Для [ошибки, пришедшей из обёрнутого ресурса](../usage/projection-resource.md#семантика), `ctx.retry` относится к его запросу. Чтобы повторить запрос всего набора из Suspense boundary, вызовите `projection.invalidate(args)` при сбросе.

## См. также

- [Ресурс](../usage/resource.md)
- [Проекционный ресурс](../usage/projection-resource.md)
- [Команда](../usage/command.md)
- [Снимок (SSR / гидрация)](../usage/snapshot.md)
- [Lifecycle hooks](../usage/lifecycle.md)


[снимок]: ../usage/snapshot.md
[удержание]: ../concepts/cache.md#время-удержания-записи
[lifecycle]: ../usage/lifecycle.md
[ресурс]: ../usage/resource.md
[проекционный ресурс]: ../usage/projection-resource.md
[команда]: ../usage/command.md
