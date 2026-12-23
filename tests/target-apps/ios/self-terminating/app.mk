# Holds the app before its own code runs, until frooky has installed its hooks (frooky -f re.frida.Gadget)
GADGET_ON_LOAD := wait
# SelfCheck.m runs before main(), where frooky can only hook it while Gadget holds the app
OBJC_SOURCES   := $(if $(filter 1,$(GADGET)),$(OBJC_SOURCES))
