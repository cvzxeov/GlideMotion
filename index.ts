import definePlugin from "@utils/types";

import { startGlideEffects, stopGlideEffects } from "./featureRuntime";
import { glideSettings } from "./glideSettings";
import { startGlideToolbar, stopGlideToolbar } from "./glideToolbar";
import { makeKey } from "./motion";
import style from "./style.css?managed";

const author = { name: "cvzxeov", id: 665831333708300318n };

export default definePlugin({
    name: "GlideMotion",
    description: "Плавно перемещает плитки голосового звонка при переходе из сетки в фокус.",
    authors: [author],
    tags: ["Voice", "Appearance"],
    enabledByDefault: false,
    dependencies: ["HeaderBarAPI"],
    settings: glideSettings,
    managedStyle: style,
    patches: [{
        find: ".VOICE_CHANNEL_TILE,children:",
        replacement: {
            match: /(\.VOICE_CHANNEL_TILE,children:\(0,\i\.jsx\)\(\i\.\i,\{streamKey:(\i)\.id,enableZoom:\i,children:\(0,\i\.jsx\)\("div",\{)/,
            replace: '$1"data-glide-tile":$self.makeKey($2),'
        }
    }],
    makeKey,
    start() {
        startGlideEffects();
        startGlideToolbar();
    },
    stop() {
        stopGlideToolbar();
        stopGlideEffects();
    }
});
