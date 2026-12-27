; MBOKA Mon RH — étapes propres à l'installateur (incluses par electron-builder).
; Les données vivent dans $APPDATA (contexte « all » = C:\ProgramData)\MBOKA Mon RH, jamais dans le dossier d'installation.

; Contrat de licence : une case « J'accepte » à cocher ; le bouton Suivant reste grisé tant qu'elle ne l'est pas.
!define MUI_LICENSEPAGE_CHECKBOX

!macro customInstall
  SetShellVarContext all
  CreateDirectory "$APPDATA\MBOKA Mon RH"
  ; Tous les utilisateurs Windows de ce poste (groupe Utilisateurs, SID S-1-5-32-545) peuvent
  ; lire et écrire les données de l'application.
  nsExec::ExecToLog 'icacls "$APPDATA\MBOKA Mon RH" /grant *S-1-5-32-545:(OI)(CI)M /T /Q'
!macroend

!macro customUnInstall
  SetShellVarContext all
  ; Pendant une mise à jour, l'ancienne version est désinstallée : ne jamais toucher aux données.
  ${ifNot} ${isUpdated}
    IfSilent keep_data
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Supprimer aussi les données de MBOKA Mon RH (employés, paie, comptabilité, sauvegardes) ?$\r$\n$\r$\nDossier : $APPDATA\MBOKA Mon RH$\r$\n$\r$\nChoisissez « Non » pour les conserver (recommandé, par exemple avant une réinstallation)." IDYES remove_data IDNO keep_data
    remove_data:
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "Confirmez : toutes les données et sauvegardes de ce poste seront définitivement effacées." IDYES do_remove IDNO keep_data
    do_remove:
      RMDir /r "$APPDATA\MBOKA Mon RH"
    keep_data:
  ${endIf}
!macroend
