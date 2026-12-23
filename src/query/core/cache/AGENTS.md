# Cache tests

Test cache behavior through the public methods and signals of `QueryCacheEntry`.

## QueryCacheEntry and CacheEntry rules

- Only one state source (without mutable class fields or other forms of state duplication).
- All state transitions making by machine.
