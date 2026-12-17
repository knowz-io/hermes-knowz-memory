def register(ctx):
    from .provider import KnowzMemory

    ctx.register_memory_provider(KnowzMemory())
