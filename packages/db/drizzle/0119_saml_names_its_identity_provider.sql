-- A SAML connection names its identity provider's entity id itself.
--
-- Up to Better Auth 1.6, a SAML connection entered by hand (a sign-in URL and
-- a certificate, no metadata XML) used the connection's `issuer` as the
-- identity provider's entity id. 1.7 stops falling back: without
-- `idpMetadata.entityID` it refuses to build the provider, and it builds one
-- on every SAML sign-in, so every connection saved before the upgrade would
-- stop letting anyone in.
--
-- This writes the value 1.6 was already using, so nothing about which
-- assertions are accepted changes. A connection that brought metadata XML, or
-- already names an entity id, is left alone. 1.6 reads the new key first and
-- finds the same value, so an instance still running the old release keeps
-- working while this runs.
UPDATE "sso_provider"
SET "saml_config" = (
  "saml_config"::jsonb || jsonb_build_object(
    'idpMetadata',
    COALESCE(NULLIF("saml_config"::jsonb -> 'idpMetadata', 'null'::jsonb), '{}'::jsonb)
      || jsonb_build_object('entityID', "issuer")
  )
)::text
WHERE "saml_config" IS NOT NULL
  AND COALESCE("saml_config"::jsonb #>> '{idpMetadata,metadata}', '') = ''
  AND COALESCE("saml_config"::jsonb #>> '{idpMetadata,entityID}', '') = '';
