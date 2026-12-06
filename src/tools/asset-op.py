import unreal, json, os

req_path = os.environ.get("UE_CODE_PIPELINE_REQUEST", "")
R = {"action": "", "steps": [], "warnings": [], "errors": []}

if not req_path or not os.path.exists(req_path):
    R["errors"].append("request file not provided via UE_CODE_PIPELINE_REQUEST")
else:
    with open(req_path, "r", encoding="utf-8") as f:
        req = json.load(f)
    R["action"] = req.get("action", "")

    def step(name, fn):
        try:
            v = fn()
            R["steps"].append({"step": name, "ok": True, "value": str(v)[:300]})
            return v
        except Exception as e:
            R["steps"].append({"step": name, "ok": False, "value": type(e).__name__ + ": " + str(e)[:300]})
            R["errors"].append(name + ": " + str(e)[:200])
            return None

    lib = unreal.EditorAssetLibrary
    action = R["action"]

    # Any unexpected exception must still reach the result file; a silent exit
    # leaves the caller with nothing to diagnose.
    def guarded(fn):
        try:
            return fn()
        except Exception as e:
            R["errors"].append("unhandled: " + type(e).__name__ + ": " + str(e)[:300])
            return None

    def valid_path(p):
        return isinstance(p, str) and p.startswith("/Game/") and " " not in p

    if action == "create":
        path = req.get("assetPath", "")
        wanted = req.get("assetClass") or "DataAsset"
        # These engine bases are UCLASS(abstract) and cannot be instantiated; a
        # concrete subclass (usually a Blueprint class path ending in _C) is required.
        ABSTRACT_BASES = {"DataAsset", "PrimaryDataAsset"}
        if not valid_path(path):
            R["errors"].append("assetPath must look like /Game/Folder/Name")
        elif wanted in ABSTRACT_BASES:
            R["errors"].append(
                wanted + " is an abstract engine base class and cannot be created directly. "
                + "Pass assetClass as a concrete Blueprint class path, e.g. "
                + "/Game/Data/BP_MyData.BP_MyData_C, or create that Blueprint subclass first.")
        else:
            cls = None
            candidate_paths = [wanted] if wanted.startswith("/") else ["/Script/Engine." + wanted]
            for candidate in candidate_paths:
                try:
                    loaded = unreal.load_class(None, candidate)
                except Exception:
                    loaded = None
                if loaded is not None:
                    cls = loaded
                    break
            if cls is None:
                R["errors"].append("class not found: " + str(wanted)
                    + ". Pass a concrete DataAsset Blueprint class path, e.g. /Game/Data/BP_MyData.BP_MyData_C")
            else:
                tools = unreal.AssetToolsHelpers.get_asset_tools()
                factory = unreal.DataAssetFactory()
                folder = path.rsplit("/", 1)[0]
                leaf = path.rsplit("/", 1)[-1]
                made = step("create_asset", lambda: tools.create_asset(leaf, folder, cls, factory))
                if made is not None:
                    saved = step("save_asset", lambda: lib.save_asset(path, False))
                    R["destination"] = path
                    R["exists"] = step("exists", lambda: lib.does_asset_exist(path))
                    if saved is not True:
                        R["errors"].append(
                            "create did not persist: save_asset returned " + str(saved)
                            + ". The asset exists only in memory and is not available to other assets.")
                    # An abstract class creates an object that is nulled out on save,
                    # so a save that reports success but leaves no package means the
                    # class was not concrete.
                    if R["exists"] is not True:
                        R["errors"].append(
                            "the asset did not persist; " + str(wanted)
                            + " is probably abstract. Use a concrete DataAsset Blueprint subclass path.")
                    elif saved is not True:
                        R["warnings"].append(
                            "save_asset reported false; the asset exists in memory but may not be on disk. "
                            + "Check the package path and try a fresh editor session.")

    elif action == "duplicate":
        src = req.get("sourcePath", "")
        dst = req.get("destinationPath", "")
        if not (valid_path(src) and valid_path(dst)):
            R["errors"].append("sourcePath and destinationPath must look like /Game/Folder/Name")
        elif lib.does_asset_exist(src) is not True:
            R["errors"].append("source asset does not exist: " + src)
        else:
            if req.get("overwrite") and lib.does_asset_exist(dst):
                step("delete_existing", lambda: lib.delete_asset(dst))
            made = step("duplicate_asset", lambda: lib.duplicate_asset(src, dst))
            if made:
                # The copy lives in memory until saved. A failed save means the file is
                # absent, so no other asset can reference it: report a failure rather
                # than a success that quietly left nothing on disk.
                saved = step("save_asset", lambda: lib.save_asset(dst, False))
                R["destination"] = dst
                R["exists"] = step("exists", lambda: lib.does_asset_exist(dst))
                R["sourceStillExists"] = step("source_still_exists", lambda: lib.does_asset_exist(src))
                if saved is not True or R["exists"] is not True:
                    R["errors"].append(
                        "duplicate did not persist: save_asset returned " + str(saved)
                        + " and the destination exists=" + str(R["exists"])
                        + ". The in-memory copy is not available to other assets; check that the "
                        + "destination path is writable and inside a mounted content root.")

    elif action == "move":
        src = req.get("sourcePath", "")
        dst = req.get("destinationPath", "")
        if not (valid_path(src) and valid_path(dst)):
            R["errors"].append("sourcePath and destinationPath must look like /Game/Folder/Name")
        elif lib.does_asset_exist(src) is not True:
            R["errors"].append("source asset does not exist: " + src)
        elif lib.does_asset_exist(dst):
            R["errors"].append("destination already exists: " + dst)
        else:
            moved = step("rename_asset", lambda: lib.rename_asset(src, dst))
            if moved:
                saved = step("save_asset", lambda: lib.save_asset(dst, False))
                R["destination"] = dst
                R["exists"] = step("exists", lambda: lib.does_asset_exist(dst))
                R["oldPathExists"] = step("old_path_exists", lambda: lib.does_asset_exist(src))
                if saved is not True or R["exists"] is not True:
                    R["errors"].append(
                        "move did not persist: save_asset returned " + str(saved)
                        + " and the destination exists=" + str(R["exists"])
                        + ". The package was renamed in memory but may not be on disk.")
                # Only warn when the old path genuinely still resolves; a move that
                # leaves nothing behind is the clean case and needs no note.
                if R.get("oldPathExists") is True:
                    old = lib.find_asset_data(src)
                    leftover = str(old.asset_class_path.asset_name) if (old and old.package_name) else "an object"
                    R["warnings"].append(
                        "old path still resolves as " + leftover
                        + "; a redirector remains, so run an asset fixup before dependent assets are touched")

    elif action == "exists":
        R["exists"] = lib.does_asset_exist(req.get("assetPath", ""))

    else:
        R["errors"].append("unknown action: " + str(action))

    with open(req.get("resultPath"), "w", encoding="utf-8") as f:
        json.dump(R, f, indent=2)

unreal.log("ASSET_OP_DONE")
