# Глобальные настройки

RxToolkit предоставляет `DefaultOptions` для настройки глобального поведения библиотеки. Все настройки опциональны и применяются ко всему приложению.

## API

### DefaultOptions.update()

Обновляет глобальные настройки библиотеки.

```typescript
import { DefaultOptions, reduxDevtools } from '@fozy-labs/rx-toolkit';

DefaultOptions.update({
    DEVTOOLS: reduxDevtools(),
    getScopeName: () => MyScopeLibarary.getCurrentScopeName(),
});
```

## Параметры

### DEVTOOLS

**Тип:** `DevtoolsLike | null`  
**По умолчанию:** `null`

Интеграция с devtools для сигналов, ресурсов и команд (Redux DevTools, `@reatom/devtools`, кастомный адаптер).

**См.** [Документация Devtools](../devtools/README.md)

---

### getScopeName

**Тип:** `(() => string | null) | null`  
**По умолчанию:** `null`

Функция для получения имени текущего scope.
Можено, например, подключить к DI систему, для раширенного devtools нейминга.

```typescript
import { DefaultOptions } from '@fozy-labs/rx-toolkit';

DefaultOptions.update({
    getScopeName: () => MyDiAbsractDi.getCurrentScopeName(),
});

// Объявляем класс
class Counter {
    value$ = Signal.state(0, '{scope}/Counter/value$');
}

// В другом месте приложения
function ChannelCounter() {
    const counter = MyDiAbsractDi.resolve<Counter>('Counter', 'ChannelScope');
    console.log(counter.value$()); // Devtools покажет имя сигнала как "ChannelScope/Counter/value$"
    return null;
} 
```

---
