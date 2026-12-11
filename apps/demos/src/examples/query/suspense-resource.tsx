import React from 'react';
import { createApi } from '@fozy-labs/rx-toolkit';
import { reactHooksPlugin } from '@fozy-labs/rx-toolkit/react';
import { Button, Card, CardBody, CardHeader, Divider, Spinner } from '@heroui/react';

interface User {
    id: number;
    name: string;
    role: string;
    emoji: string;
}

const DB: Record<number, User> = {
    1: { id: 1, name: 'Ада Лавлейс', role: 'Первый программист', emoji: '👩‍💻' },
    2: { id: 2, name: 'Алан Тьюринг', role: 'Криптограф', emoji: '🧠' },
    3: { id: 3, name: 'Грейс Хоппер', role: 'Контр-адмирал', emoji: '⚓' },
    4: { id: 4, name: 'Кэтрин Джонсон', role: 'Математик', emoji: '🚀' },
};

class RetryableProfileError extends Error {
    constructor(cause: unknown, readonly retry: () => void) {
        super(cause instanceof Error ? cause.message : 'Не удалось загрузить профиль', { cause });
    }
}

const api = createApi({
    plugins: [reactHooksPlugin()],
    mapError: (cause, ctx) =>
        ctx.source === 'query' ? new RetryableProfileError(cause, ctx.retry) : cause,
});

// Simulate a transient failure the first time profile #4 is requested.
let failedProfile4 = false;
const userResource = api.createResource({
    key: 'suspense-user',
    queryFn: async ({ id }: { id: number }): Promise<User> => {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (id === 4 && !failedProfile4) {
            failedProfile4 = true;
            throw new Error('Временная ошибка загрузки профиля #4');
        }
        return DB[id];
    },
});

interface BoundaryProps {
    onBack: () => void;
    children?: React.ReactNode;
}

class ProfileErrorBoundary extends React.Component<BoundaryProps, { error: Error | null }> {
    state: { error: Error | null } = { error: null };

    static getDerivedStateFromError(error: Error) {
        return { error };
    }

    render() {
        const { error } = this.state;
        if (error) {
            return (
                <div className="p-4 bg-danger-50 border border-danger-200 rounded-lg text-center space-y-3">
                    <p className="text-danger font-semibold">❌ {error.message}</p>
                    {error instanceof RetryableProfileError && (
                        <Button
                            color="danger"
                            onPress={() => {
                                error.retry();
                                this.setState({ error: null });
                            }}
                        >
                            Повторить запрос
                        </Button>
                    )}
                    <Button color="danger" variant="flat" onPress={this.props.onBack}>
                        Вернуться к рабочему профилю
                    </Button>
                </div>
            );
        }
        return this.props.children;
    }
}

// The hook suspends until there is data to render or an error to throw.
function ProfileCard({ id }: { id: number }) {
    const { data, isInvalidating } = userResource.useSuspenseResource({ id });

    return (
        <div className="p-4 bg-default-100 rounded-lg flex items-center gap-4">
            <span className="text-4xl">{data.emoji}</span>
            <div>
                <p className="text-lg font-bold">
                    {data.name} {isInvalidating && '🔄'}
                </p>
                <p className="text-sm text-default-500">{data.role}</p>
                <p className="text-xs text-default-400 mt-1">user #{data.id}</p>
            </div>
        </div>
    );
}

export function Base() {
    const [id, setId] = React.useState(1);

    return (
        <Card>
            <CardHeader className="text-xl font-bold">🧑‍💻 Профиль через React Suspense</CardHeader>
            <Divider />
            <CardBody className="space-y-4">
                <div className="flex gap-2 flex-wrap">
                    {[1, 2, 3, 4].map(n => (
                        <Button
                            key={n}
                            size="sm"
                            color={n === 4 ? 'danger' : 'primary'}
                            variant={id === n ? 'solid' : 'flat'}
                            onPress={() => setId(n)}
                        >
                            {n === 4 ? '#4 (сбой при первой загрузке)' : `#${n}`}
                        </Button>
                    ))}
                </div>

                {/*
                  Remount the Error Boundary when switching to another profile.
                */}
                <ProfileErrorBoundary key={id} onBack={() => setId(1)}>
                    <React.Suspense
                        fallback={
                            <div className="flex justify-center py-8">
                                <Spinner label="Загрузка профиля..." />
                            </div>
                        }
                    >
                        <ProfileCard id={id} />
                    </React.Suspense>
                </ProfileErrorBoundary>

                <Divider />
                <p className="text-xs text-default-400 text-center">
                    Первый показ профиля «подвешивает» Suspense (Spinner). Уже загруженные профили
                    показываются мгновенно из кэша. Первая загрузка профиля #4 падает;
                    кнопка «Повторить запрос» запускает его снова и сбрасывает Error Boundary.
                </p>
            </CardBody>
        </Card>
    );
}
