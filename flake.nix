{
  description = "OpenCode development flake";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    # Experimental: pending nix-community/bun2nix#101 merge. Pins the PR head so
    # the additive .#opencode-bun2nix path can parse this repo's github/tarball deps.
    bun2nix = {
      url = "github:nix-community/bun2nix/aab1304b92ab5bd5dc4a1a5fc6ba108d166509da";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    { self, nixpkgs, bun2nix, ... }:
    let
      systems = [
        "aarch64-linux"
        "x86_64-linux"
        "aarch64-darwin"
        "x86_64-darwin"
      ];
      forEachSystem = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      rev = self.shortRev or self.dirtyShortRev or "dirty";
    in
    {
      devShells = forEachSystem (pkgs: {
        default =
          let
            # Pin bun to the repo packageManager version. DevShell-only so the
            # hashed production build (nix/node_modules.nix) keeps using nixpkgs bun.
            pkgs' = pkgs.extend (final: prev: {
              bun = final.callPackage ./nix/bun.nix { };
            });
          in
          pkgs'.mkShell {
            packages = with pkgs'; [
              bun
              nodejs_24
              (python3.withPackages (p: [ p.setuptools ]))
              pkg-config
              openssl
              git
              ripgrep
            ];
            shellHook = ''
              echo "opencode dev · bun $(bun --version)"
              if [ ! -d node_modules ]; then
                echo "node_modules missing → bun install"
                bun install
              fi
            '';
          };
      });

      overlays = {
        default =
          final: _prev:
          let
            node_modules = final.callPackage ./nix/node_modules.nix {
              inherit rev;
            };
          in
          rec {
            # opencode is packaged via bun2nix (promoted default). This auto-
            # generates the deps set from bun.lock (opencode-deps.nix), avoiding
            # manual hashes.json maintenance. Pinned to nix-community/bun2nix PR
            # #101 head (rev aab1304); switch to a released bun2nix once #101
            # merges upstream.
            opencode = (final.extend bun2nix.overlays.default).callPackage ./nix/opencode-bun2nix.nix { };
            # FOD (hashed node_modules) fallback — the previous default. Kept as
            # a one-line revert target if the bun2nix path regresses.
            opencode-fod = final.callPackage ./nix/opencode.nix {
              inherit node_modules;
            };
            opencode-desktop = final.callPackage ./nix/desktop.nix {
              inherit opencode;
            };
          };
      };

      packages = forEachSystem (
        pkgs:
        let
          node_modules = pkgs.callPackage ./nix/node_modules.nix {
            inherit rev;
          };
        in
        rec {
          default = opencode;
          # opencode is packaged via bun2nix (promoted default). See overlays.default.
          opencode = (pkgs.extend bun2nix.overlays.default).callPackage ./nix/opencode-bun2nix.nix { };
          # FOD (hashed node_modules) fallback — the previous default.
          opencode-fod = pkgs.callPackage ./nix/opencode.nix {
            inherit node_modules;
          };
          # Bun pinned to the repo packageManager version (nixpkgs lags behind).
          # Vendored nixpkgs derivation; standalone verification target.
          bun = pkgs.callPackage ./nix/bun.nix { };
          opencode-desktop = pkgs.callPackage ./nix/desktop.nix {
            inherit opencode;
          };
          # Updater derivation with fakeHash - build fails and reveals correct hash
          node_modules_updater = node_modules.override {
            hash = pkgs.lib.fakeHash;
          };
        }
      );
    };
}
