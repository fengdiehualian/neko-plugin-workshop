from plugin.sdk.plugin import NekoPluginBase, Ok, neko_plugin, plugin_entry


@neko_plugin
class ConformancePlugin(NekoPluginBase):
    @plugin_entry(
        id="ping",
        name="ping",
        description="一致性检查用最小入口,返回 pong。",
    )
    async def ping(self, **_):
        return Ok({"pong": True})
