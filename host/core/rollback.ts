// A call that fails changes nothing: a command says how to put back what it is about to change (onFail), and dispatch()
// runs that, last change first, when the command throws. After Effects' own Undo is not used for this: a script's Undo
// can run late, after the next edit, and would take that back instead (seen in AE 26.5).

var ROLLBACK: (() => void)[] = [];

// Call just before (or right after) a change: undo puts it back if the command fails later on.
function onFail(undo: () => void): void { ROLLBACK.push(undo); }

// Put back everything the failed command changed. A step that cannot be undone must not stop the others.
function rollBack(): void { while (ROLLBACK.length) safe(ROLLBACK.pop()!); }

// o[k] = v, put back if the command fails. For attributes of layers, comps and items.
function put(o: any, k: string, v: any): void {
  var old = o[k];
  onFail(function () { o[k] = old; });
  o[k] = v;
}

// put for an attribute only some layers have: After Effects throws on the others, which is told as message.
function putOr(o: any, k: string, v: any, message: string, hint?: string): void {
  try { put(o, k, v); } catch (e) { fail("BAD_ARGS", message, hint); }
}

// Put a property back exactly (every key with its settings, or its value; its expression) if the command fails.
function keepProp(p: Prop): void {
  var keys = p.numKeys ? snapAll(p) : null, old = keys ? undefined : safe(function () { return p.canVaryOverTime ? p.valueAtTime(0, true) : p.value; }),
    ex = p.canSetExpression ? p.expression : "", on = p.expressionEnabled;
  onFail(function () {
    if (p.canSetExpression && p.expression !== ex) { p.expression = ex; if (p.expressionEnabled !== on) p.expressionEnabled = on; }
    if (keys) { replaceKeys(p, keys, 0); return; }
    while (p.numKeys) p.removeKey(p.numKeys);
    if (old !== undefined) p.setValue(old);
  });
}

// Take a layer this command made out again if it fails, with the solid After Effects made for it.
function dropOnFail(l: Layer): void {
  onFail(function () {
    var src = (l as AVLayer).source as any, solid = !!src && src.mainSource instanceof SolidSource;
    l.remove();
    if (solid && src.usedIn.length === 0) src.remove();
  });
}
