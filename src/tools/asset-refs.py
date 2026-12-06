import unreal, json, os

# Referencer query through the Asset Registry.
#
# This runs inside a headless editor because the registry is an editor-side index: the
# .uasset files on disk record their own dependencies, but not who points at them.
# k2_get_referencers is BlueprintCallable, so it is exposed here as get_referencers.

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

    action = R["action"]

    def normalize_package(path):
        # /Game/A/B.B -> /Game/A/B ; a bare path is already a package path.
        if not isinstance(path, str) or not path.startswith("/"):
            return ""
        return path.split(".")[0] if "." in path.rsplit("/", 1)[-1] else path

    if action in ("find_referencers", "find_dependencies"):
        package = normalize_package(req.get("assetPath", ""))
        if len(package) == 0:
            R["errors"].append("assetPath must be a package path such as /Game/Data/DA_Rifle")
        else:
            registry = step("get_registry", lambda: unreal.AssetRegistryHelpers.get_asset_registry())
            if registry is not None:
                # The registry is populated while the editor starts; wait so a query
                # right after launch does not silently return an empty set.
                step("wait_for_completion", lambda: registry.wait_for_completion())

                options = None
                try:
                    options = unreal.AssetRegistryDependencyOptions(
                        include_soft_package_references=True,
                        include_hard_package_references=True,
                        include_searchable_names=False,
                        include_soft_management_references=True,
                        include_hard_management_references=True,
                    )
                except Exception as e:
                    R["warnings"].append("using default dependency options: " + str(e)[:160])

                found = None
                if action == "find_referencers":
                    found = step("get_referencers", lambda: registry.get_referencers(package, options)
                                 if options is not None else registry.get_referencers(package))
                else:
                    found = step("get_dependencies", lambda: registry.get_dependencies(package, options)
                                 if options is not None else registry.get_dependencies(package))

                if found is not None:
                    names = sorted({str(item) for item in found})
                    R["assetPath"] = package
                    R["count"] = len(names)
                    R["assets"] = names

    elif action == "info":
        package = normalize_package(req.get("assetPath", ""))
        registry = step("get_registry", lambda: unreal.AssetRegistryHelpers.get_asset_registry())
        if registry is not None and len(package) > 0:
            step("wait_for_completion", lambda: registry.wait_for_completion())
            data = step("find_asset_data", lambda: registry.get_asset_by_object_path(package + "." + package.rsplit("/", 1)[-1]))
            if data is not None:
                R["assetPath"] = package
                R["class"] = str(data.asset_class_path.asset_name)
                R["package"] = str(data.package_name)

    else:
        R["errors"].append("unknown action: " + str(action))

    with open(req.get("resultPath"), "w", encoding="utf-8") as f:
        json.dump(R, f, indent=2)

unreal.log("ASSET_REFS_DONE")